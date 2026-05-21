import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, ChevronDown, ChevronRight, Copy, RefreshCw, Wrench } from "lucide-react";
import PageShell from "@/components/PageShell";
import { Button } from "@/components/ui/button";
import { useGateway } from "@/gateway/hooks";
import { cn } from "@/lib/utils";

/**
 * Observe — trace viewer over our existing prompt-capture data.
 *
 * Backed by the gateway's `observe.sessions.list` + `observe.session.get`
 * RPCs (plugin/src/rpc/observe.ts), which scan capture files already
 * written by the llm-capture hook. No new data pipeline — pure UI on
 * data we've been recording all along.
 *
 * Three columns:
 *   - Left: sessions list (newest first; agentId + model + tokens + ago)
 *   - Right: when a session is selected, show full capture
 *       - system prompt (collapsible — usually long)
 *       - last user prompt
 *       - tool list (expandable per-tool schema)
 *       - provider/model + token totals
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
    <div className="border border-border rounded-lg bg-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-3 py-2 text-sm font-semibold hover:bg-muted/50 transition-colors"
      >
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        <span className="flex-1 text-left">{title}</span>
        {badge && (
          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">
            {badge}
          </span>
        )}
      </button>
      {open && <div className="border-t border-border p-3">{children}</div>}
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
      className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
      title="Copy to clipboard"
    >
      <Copy className="w-3 h-3" />
      {copied ? "copied" : "copy"}
    </button>
  );
}

export default function Observe() {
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
        // Graceful degradation if gateway plugin missing this RPC
        if (/unknown method/i.test(msg)) {
          setError("plugin_not_loaded");
        } else {
          setError(msg);
        }
      }
    } catch (e: any) {
      setError(e?.message ?? "Unable to list sessions");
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

  if (error === "plugin_not_loaded") {
    return (
      <PageShell maxWidth="full">
        <div className="max-w-2xl mx-auto rounded-lg border border-[hsl(var(--status-warn))] bg-[hsl(var(--status-warn))]/10 p-6">
          <div className="text-sm font-semibold mb-2">Gateway plugin not loaded</div>
          <p className="text-sm text-muted-foreground">
            The Observe page needs the <code className="text-xs px-1 rounded bg-muted">observe.*</code> RPCs from the
            team-orchestration plugin. They were added in this commit — make sure the plugin has been rebuilt and the
            gateway restarted, then refresh.
          </p>
          <Button onClick={() => void refresh()} variant="outline" size="sm" className="mt-4">
            <RefreshCw className="w-4 h-4 mr-2" />
            Retry
          </Button>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell maxWidth="full" padding="p-0">
      <div className="flex h-full flex-col">
        {/* Header */}
        <div className="border-b border-border bg-card px-4 py-3 flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-brand-icon" />
            <span className="text-sm font-semibold">Observe</span>
            <span className="text-xs text-muted-foreground">
              {total} session{total === 1 ? "" : "s"}
            </span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              className="h-8 rounded-md border border-border bg-card px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="">All agents</option>
              {agentIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <Button onClick={() => void refresh()} variant="outline" size="sm" disabled={loading}>
              <RefreshCw className={cn("w-4 h-4 mr-2", loading && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Left: sessions list */}
          <div className="w-[360px] shrink-0 border-r border-border overflow-y-auto bg-muted/20">
            {loading && sessions.length === 0 ? (
              <div className="p-6 text-xs text-muted-foreground text-center">Loading captures…</div>
            ) : sessions.length === 0 ? (
              <div className="p-6 text-xs text-muted-foreground text-center">
                No captures yet. They'll appear here automatically once any agent answers a prompt.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {sessions.map((s) => {
                  const isSelected =
                    selected?.agentId === s.agentId && selected?.fileHash === s.fileHash;
                  return (
                    <button
                      key={`${s.agentId}:${s.fileHash}`}
                      type="button"
                      onClick={() => setSelected({ agentId: s.agentId, fileHash: s.fileHash })}
                      className={cn(
                        "w-full text-left px-3 py-2.5 hover:bg-card transition-colors",
                        isSelected && "bg-card border-l-2 border-l-brand-icon",
                      )}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-sm font-semibold truncate flex-1">
                          {s.agentId}
                          {s.isLatest && (
                            <span className="ml-2 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-brand-icon/15 text-brand-icon">
                              LATEST
                            </span>
                          )}
                        </span>
                        <span className="text-[10px] text-muted-foreground shrink-0">{timeAgo(s.capturedAt)}</span>
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        {s.provider}/{s.model}
                      </div>
                      <div className="mt-1 flex items-center gap-3 text-[11px] text-muted-foreground">
                        <span>in {fmtTokens(s.inputTokens)}</span>
                        <span>out {fmtTokens(s.outputTokens)}</span>
                        <span>
                          <Wrench className="w-3 h-3 inline mr-0.5" />
                          {s.toolCount}
                        </span>
                        <span>{s.historyCount} turns</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: capture detail */}
          <div className="flex-1 min-w-0 overflow-y-auto p-4 bg-background">
            {!selected ? (
              <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
                Select a session from the left to inspect its captured prompt.
              </div>
            ) : captureLoading ? (
              <div className="text-sm text-muted-foreground">Loading capture…</div>
            ) : !capture ? (
              <div className="text-sm text-muted-foreground">No data for this session.</div>
            ) : (
              <div className="max-w-4xl mx-auto space-y-3">
                {/* Header strip */}
                <div className="rounded-lg border border-border bg-card p-3">
                  <div className="text-xs font-semibold text-muted-foreground mb-1">SESSION</div>
                  <div className="text-sm font-mono text-foreground break-all">
                    {capture.sessionKey ?? "(no sessionKey)"}
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <span className="text-muted-foreground">Provider/model</span>
                      <div className="font-mono text-foreground">
                        {capture.provider}/{capture.model}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Captured</span>
                      <div className="font-mono text-foreground">{new Date(capture.capturedAt).toLocaleString()}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Input tokens</span>
                      <div className="font-mono text-foreground">{fmtTokens(capture.inputTokens ?? null)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Output tokens</span>
                      <div className="font-mono text-foreground">{fmtTokens(capture.outputTokens ?? null)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">History</span>
                      <div className="font-mono text-foreground">{capture.historyCount} turns</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Tools loaded</span>
                      <div className="font-mono text-foreground">{capture.tools.length}</div>
                    </div>
                  </div>
                </div>

                {/* Last user prompt */}
                <Collapsible
                  title="User prompt (last turn)"
                  badge={`${capture.userPrompt.length} chars`}
                  defaultOpen={true}
                >
                  <div className="flex items-center justify-end mb-2">
                    <CopyButton text={capture.userPrompt} />
                  </div>
                  <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-muted/30 p-3 rounded">
                    {capture.userPrompt || "(empty)"}
                  </pre>
                </Collapsible>

                {/* System prompt */}
                <Collapsible
                  title="System prompt"
                  badge={`${capture.systemPrompt.length} chars`}
                  defaultOpen={false}
                >
                  <div className="flex items-center justify-end mb-2">
                    <CopyButton text={capture.systemPrompt} />
                  </div>
                  <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-muted/30 p-3 rounded max-h-[60vh] overflow-y-auto">
                    {capture.systemPrompt}
                  </pre>
                </Collapsible>

                {/* Tools */}
                <Collapsible title="Tools loaded" badge={`${capture.tools.length}`} defaultOpen={false}>
                  {capture.tools.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No tools loaded for this turn.</p>
                  ) : (
                    <div className="space-y-2">
                      {capture.tools.map((t, i) => (
                        <Collapsible
                          key={`${t.name}:${i}`}
                          title={t.name}
                          badge={t.description.slice(0, 50) + (t.description.length > 50 ? "…" : "")}
                        >
                          <div className="space-y-2">
                            <div>
                              <div className="text-[11px] font-semibold text-muted-foreground mb-1">DESCRIPTION</div>
                              <p className="text-xs text-foreground">{t.description || "(no description)"}</p>
                            </div>
                            <div>
                              <div className="text-[11px] font-semibold text-muted-foreground mb-1">SCHEMA</div>
                              <pre className="text-[11px] font-mono bg-muted/30 p-2 rounded overflow-x-auto">
                                {JSON.stringify(t.schema, null, 2)}
                              </pre>
                            </div>
                          </div>
                        </Collapsible>
                      ))}
                    </div>
                  )}
                </Collapsible>
              </div>
            )}
          </div>
        </div>
      </div>
    </PageShell>
  );
}
