import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, ChevronDown, ChevronRight, Copy, RefreshCw, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { useGateway } from "@/gateway/hooks";
import { cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * /manage/observe — LLM trace viewer.
 *
 * Reads existing prompt-capture data (one JSON file per session, written
 * by hooks/llm-capture.ts) via two gateway RPCs in plugin/src/rpc/observe.ts.
 *
 * Layout mirrors Voice (the design reference for premium operator surfaces):
 *   - Header row: icon-in-rounded-bg + h1 + subtitle + status badges
 *   - Two-column grid: 380px session list + flexible capture detail
 *   - Card primitives (rounded-lg, --shadow-xs, Figma-spec border)
 */

interface SessionSummary {
  agentId: string;
  fileHash: string;
  sessionKey: string | null;
  capturedAt: number;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  toolCount: number;
  historyCount: number;
  isLatest: boolean;
}

interface CapturedTool {
  name: string;
  description: string;
  schema: unknown;
}

interface CapturedLlmInput {
  systemPrompt: string;
  userPrompt: string;
  historyCount: number;
  provider: string;
  model: string;
  imagesCount: number;
  tools: CapturedTool[];
  capturedAt: number;
  sessionKey?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

function timeAgo(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function fmtTokens(n: number | null): string {
  if (n == null) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function Collapsible({
  title,
  badge,
  children,
  defaultOpen = false,
}: {
  title: string;
  badge?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border border-border bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-4 py-3 text-sm font-semibold hover:bg-muted/50 transition-colors rounded-lg"
      >
        {open ? <ChevronDown className="w-4 h-4 text-muted-foreground" /> : <ChevronRight className="w-4 h-4 text-muted-foreground" />}
        <span className="flex-1 text-left text-foreground">{title}</span>
        {badge && (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
            {badge}
          </span>
        )}
      </button>
      {open && <div className="border-t border-border p-4">{children}</div>}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
      title="Copy to clipboard"
    >
      <Copy className="w-3.5 h-3.5" />
      {copied ? "copied" : "copy"}
    </button>
  );
}

const OBSERVE_ASSIST_DEF = defineAssist({
  id: "manage-observe",
  title: "Observe",
  coverage: {
    level: "info",
    notes:
      "A read-only diagnostic. It shows exactly what each agent turn was sent; no agent action is wired, " +
      "and the operator drives it.",
  },
  summary:
    "The Observe page: a trace viewer over captured agent turns. Each entry is one turn -- provider and " +
    "model, the exact system prompt, the last user turn, the full set of tools the agent had (name, " +
    "description, and schema), and input/output token counts. It is a diagnostic for seeing what an agent " +
    "actually received, filterable by agent and newest-first.",
  context:
    "This is a developer-facing diagnostic (shown only when development mode is on). Captures appear " +
    "automatically after any agent answers a prompt -- there is nothing to configure and no tool to run " +
    "here. Use it to answer 'what did this agent actually get sent' questions: which model served the " +
    "turn, what the system prompt and tools were, and how many tokens went in and out. If it says the " +
    "gateway plugin is not loaded, the capture backend is unavailable until the plugin is rebuilt and the " +
    "gateway restarted. For token spend across the platform, the Usage page is the place, not this one.",
  panel: {
    title: "Observe",
    placeholder: "Ask about a captured turn…",
  },
});

export default function Observe() {
  useAssistDefinition(OBSERVE_ASSIST_DEF, "page");
  const gw = useGateway();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ agentId: string; fileHash: string } | null>(null);
  const [capture, setCapture] = useState<CapturedLlmInput | null>(null);
  const [captureLoading, setCaptureLoading] = useState(false);
  const [agentFilter, setAgentFilter] = useState<string>("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await gw.request("observe.sessions.list", {
        limit: 200,
        offset: 0,
        ...(agentFilter ? { agentId: agentFilter } : {}),
      });
      if (res.ok && res.payload) {
        const payload = res.payload as { sessions: SessionSummary[]; total: number };
        setSessions(payload.sessions);
        setTotal(payload.total);
      } else {
        const msg = res.error?.message ?? "Unable to list sessions";
        if (/unknown method/i.test(msg)) {
          setError("plugin_not_loaded");
        } else {
          setError(msg);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to list sessions");
    } finally {
      setLoading(false);
    }
  }, [gw, agentFilter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const fetchCapture = useCallback(
    async (agentId: string, fileHash: string) => {
      setCaptureLoading(true);
      setCapture(null);
      try {
        const res = await gw.request("observe.session.get", { agentId, fileHash });
        if (res.ok && res.payload) {
          setCapture((res.payload as { capture: CapturedLlmInput }).capture);
        }
      } finally {
        setCaptureLoading(false);
      }
    },
    [gw],
  );

  useEffect(() => {
    if (!selected) {
      setCapture(null);
      return;
    }
    void fetchCapture(selected.agentId, selected.fileHash);
  }, [selected, fetchCapture]);

  const agentIds = useMemo(() => {
    const set = new Set(sessions.map((s) => s.agentId));
    return Array.from(set).sort();
  }, [sessions]);

  // Plugin-missing state — premium status-warn card matching Voice page's
  // "Voice setup required" treatment.
  if (error === "plugin_not_loaded") {
    return (
      <PageShell maxWidth="full">
        <div className="space-y-6">
          <PageHeader
            icon={Activity}
            title="Observe"
            description="Trace viewer over captured LLM calls — every system prompt, user turn, tool, and token count."
          />
          <div className="space-y-4 rounded-xl border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] p-4 max-w-2xl">
            <div>
              <h3 className="text-sm font-semibold text-foreground">Gateway plugin not loaded</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                The Observe page needs the <code className="rounded bg-muted px-1.5 py-0.5 text-xs">observe.*</code> RPCs
                from the team-orchestration plugin. Rebuild the plugin and restart the gateway, then refresh.
              </p>
            </div>
            <Button onClick={() => void refresh()} variant="outline" size="sm" className="rounded-full">
              <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
              Retry
            </Button>
          </div>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">
        <PageHeader
          icon={Activity}
          title="Observe"
          description="Trace viewer over captured LLM calls — every system prompt, user turn, tool, and token count."
          actions={
            <>
              <Badge variant="secondary" className="shrink-0">
                {total}<span className="hidden sm:inline">&nbsp;session{total === 1 ? "" : "s"}</span>
              </Badge>
              <select
                value={agentFilter}
                onChange={(e) => setAgentFilter(e.target.value)}
                className="h-8 sm:h-9 min-w-0 rounded-full border border-border bg-card px-2 sm:px-3 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
              >
                <option value="">All agents</option>
                {agentIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <Button onClick={() => void refresh()} variant="outline" size="sm" disabled={loading} className="rounded-full px-2 sm:px-3 shrink-0">
                <RefreshCw className={cn("w-3.5 h-3.5 sm:mr-1.5", loading && "animate-spin")} />
                <span className="hidden sm:inline">Refresh</span>
              </Button>
            </>
          }
        />

        {/* Two-column grid */}
        <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
          {/* Sessions list */}
          <Card className="h-fit">
            <CardHeader>
              <CardTitle>Sessions</CardTitle>
              <CardDescription>
                One capture per agent turn. Newest first. Click to inspect the full prompt.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {loading && sessions.length === 0 ? (
                <div className="px-6 py-10 text-sm text-muted-foreground text-center">Loading captures…</div>
              ) : sessions.length === 0 ? (
                <div className="px-6 py-10 text-sm text-muted-foreground text-center">
                  No captures yet. They'll appear here automatically once any agent answers a prompt.
                </div>
              ) : (
                <div className="divide-y divide-border max-h-[70vh] overflow-y-auto">
                  {sessions.map((s) => {
                    const isSelected =
                      selected?.agentId === s.agentId && selected?.fileHash === s.fileHash;
                    return (
                      <button
                        key={`${s.agentId}:${s.fileHash}`}
                        type="button"
                        onClick={() => setSelected({ agentId: s.agentId, fileHash: s.fileHash })}
                        className={cn(
                          "w-full text-left px-3 sm:px-5 py-2.5 sm:py-3 hover:bg-muted/30 transition-colors",
                          isSelected && "bg-muted/50 border-l-2 border-l-brand-icon",
                        )}
                      >
                        <div className="flex items-center gap-2 mb-0.5 sm:mb-1">
                          <span className="text-sm font-semibold truncate flex-1 text-foreground">{s.agentId}</span>
                          {s.isLatest && (
                            <Badge variant="outline" className="text-[10px] h-4 px-1.5 font-medium shrink-0">
                              LATEST
                            </Badge>
                          )}
                          <span className="text-[11px] text-muted-foreground shrink-0">{timeAgo(s.capturedAt)}</span>
                        </div>
                        <div className="text-[11px] sm:text-xs text-muted-foreground truncate">
                          {s.provider} / {s.model}
                        </div>
                        <div className="mt-1.5 flex items-center gap-3 text-[11px] text-muted-foreground">
                          <span>in {fmtTokens(s.inputTokens)}</span>
                          <span>out {fmtTokens(s.outputTokens)}</span>
                          <span className="inline-flex items-center gap-0.5">
                            <Wrench className="w-3 h-3" />
                            {s.toolCount}
                          </span>
                          <span>{s.historyCount} turns</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Capture detail */}
          <div className="space-y-6">
            {!selected ? (
              <Card>
                <CardContent className="py-16 text-center text-sm text-muted-foreground">
                  Select a session from the left to inspect its captured prompt.
                </CardContent>
              </Card>
            ) : captureLoading ? (
              <Card>
                <CardContent className="py-10 text-sm text-muted-foreground text-center">Loading capture…</CardContent>
              </Card>
            ) : !capture ? (
              <Card>
                <CardContent className="py-10 text-sm text-muted-foreground text-center">
                  No data for this session.
                </CardContent>
              </Card>
            ) : (
              <>
                {/* Session metadata card */}
                <Card>
                  <CardHeader>
                    <CardTitle>Session</CardTitle>
                    <CardDescription>
                      <span className="font-mono break-all">{capture.sessionKey ?? "(no sessionKey)"}</span>
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
                      <div>
                        <div className="text-xs text-muted-foreground">Provider / model</div>
                        <div className="mt-1 font-mono text-foreground">
                          {capture.provider} / {capture.model}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">Captured</div>
                        <div className="mt-1 font-mono text-foreground">
                          {new Date(capture.capturedAt).toLocaleString()}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">History</div>
                        <div className="mt-1 font-mono text-foreground">{capture.historyCount} turns</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">Input tokens</div>
                        <div className="mt-1 font-mono text-foreground">{fmtTokens(capture.inputTokens ?? null)}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">Output tokens</div>
                        <div className="mt-1 font-mono text-foreground">{fmtTokens(capture.outputTokens ?? null)}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">Tools loaded</div>
                        <div className="mt-1 font-mono text-foreground">{capture.tools.length}</div>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* Prompts card */}
                <Card>
                  <CardHeader>
                    <CardTitle>Prompts</CardTitle>
                    <CardDescription>
                      The system prompt and the most recent user turn. Click to expand.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <Collapsible
                      title="User prompt (last turn)"
                      badge={`${capture.userPrompt.length} chars`}
                      defaultOpen={true}
                    >
                      <div className="flex items-center justify-end mb-2">
                        <CopyButton text={capture.userPrompt} />
                      </div>
                      <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-card p-3 rounded-md border border-border max-h-[40vh] overflow-y-auto">
                        {capture.userPrompt || "(empty)"}
                      </pre>
                    </Collapsible>

                    <Collapsible
                      title="System prompt"
                      badge={`${capture.systemPrompt.length} chars`}
                      defaultOpen={false}
                    >
                      <div className="flex items-center justify-end mb-2">
                        <CopyButton text={capture.systemPrompt} />
                      </div>
                      <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-card p-3 rounded-md border border-border max-h-[60vh] overflow-y-auto">
                        {capture.systemPrompt}
                      </pre>
                    </Collapsible>
                  </CardContent>
                </Card>

                {/* Tools card */}
                <Card>
                  <CardHeader>
                    <CardTitle>Tools loaded</CardTitle>
                    <CardDescription>
                      Every tool the agent had available on this turn — name, description, and JSON schema.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {capture.tools.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No tools loaded for this turn.</p>
                    ) : (
                      <div className="space-y-2">
                        {capture.tools.map((t, i) => (
                          <Collapsible
                            key={`${t.name}:${i}`}
                            title={t.name}
                            badge={t.description.slice(0, 60) + (t.description.length > 60 ? "…" : "")}
                          >
                            <div className="space-y-3">
                              <div>
                                <div className="text-xs font-semibold text-muted-foreground mb-1">Description</div>
                                <p className="text-sm text-foreground">{t.description || "(no description)"}</p>
                              </div>
                              <div>
                                <div className="text-xs font-semibold text-muted-foreground mb-1">Schema</div>
                                <pre className="text-xs font-mono bg-card p-3 rounded-md border border-border overflow-x-auto">
                                  {JSON.stringify(t.schema, null, 2)}
                                </pre>
                              </div>
                            </div>
                          </Collapsible>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
      </div>
    </PageShell>
  );
}
