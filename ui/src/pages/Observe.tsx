import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Activity, ChevronDown, ChevronRight, Copy, RefreshCw, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeTitle, NoticeText } from "@/components/ui/notice";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import {
  SessionList,
  SessionDetailView,
  type SessionSummary as RawSessionSummary,
} from "@/components/sessions/raw-sessions";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { useGateway } from "@/gateway/hooks";
import { appendUnique, cn } from "@/lib/utils";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * /admin/observe — LLM diagnostics with two tabs.
 *
 *   • Trace    — reads existing prompt-capture data (one JSON file per
 *                captured turn, written by hooks/llm-capture.ts) via the
 *                observe.* runtime RPCs (runtime/src/gateway/server-methods/observe.ts).
 *   • Sessions — the full raw-transcript viewer over every real runtime
 *                session (debug.session.* RPCs). Shared with /debug/sessions
 *                via components/sessions/raw-sessions.tsx. Every message with
 *                its raw per-message metadata; endless scroll.
 *
 * Both session lists are endless-scroll.
 *
 * Layout mirrors Voice (the design reference for premium operator surfaces):
 *   - Header row: icon-in-rounded-bg + h1 + subtitle
 *   - Tab strip, then per-tab content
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

/** Captures fetched per page of the Trace list (endless scroll). */
const TRACE_PAGE_SIZE = 100;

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
    <div className="rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] shadow-surface">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-4 py-3 text-sm font-semibold hover:bg-[color-mix(in_srgb,hsl(var(--muted))_50%,hsl(var(--card)))] transition-colors rounded-lg"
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
      "A read-only diagnostic. It shows exactly what each agent turn was sent and the raw session transcripts; " +
      "no agent action is wired, and the operator drives it.",
  },
  summary:
    "The Observe page has two tabs. Trace is a viewer over captured agent turns — provider and model, the exact " +
    "system prompt, the last user turn, the full set of tools the agent had (name, description, and schema), and " +
    "input/output token counts. Conversations is the full raw-transcript inspector over every runtime conversation: each " +
    "message with its raw per-message metadata (real provider usage, model, stop reason, provenance, system-entry " +
    "data, tool calls), with endless scroll. It is a diagnostic for seeing what an agent actually received and did.",
  context:
    "This is a developer-facing diagnostic (shown only when development mode is on). Trace captures appear " +
    "automatically after any agent answers a prompt — there is nothing to configure. Conversations lists every conversation " +
    "the runtime has loaded; click a row to read its full transcript. Use it to answer 'what did this agent get " +
    "sent and what did it do' questions. If it says the runtime plugin is not loaded, the capture/session backend " +
    "is unavailable until the plugin is rebuilt and the runtime restarted. For token spend across the platform, " +
    "the Usage page is the place, not this one.",
  panel: {
    autoOpen: true,
    title: "Observe",
    placeholder: "Ask about a captured turn or a session…",
  },
});

export default function Observe() {
  useAssistDefinition(OBSERVE_ASSIST_DEF, "page");
  const gw = useGateway();
  const location = useLocation();
  const navigate = useNavigate();
  const tab: "trace" | "sessions" = location.pathname.endsWith("/conversations")
    ? "sessions"
    : "trace";

  // --- Trace tab (prompt-capture) state ------------------------------------
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ agentId: string; fileHash: string } | null>(null);
  const [capture, setCapture] = useState<CapturedLlmInput | null>(null);
  const [captureLoading, setCaptureLoading] = useState(false);
  const [agentFilter, setAgentFilter] = useState<string>("");

  const traceScrollRef = useRef<HTMLDivElement>(null);
  const traceSentinelRef = useRef<HTMLDivElement>(null);
  const inFlightRef = useRef(false);
  const sessionsLenRef = useRef(0);
  useEffect(() => {
    sessionsLenRef.current = sessions.length;
  }, [sessions.length]);
  // Bumped on every reset. An in-flight "more" drops its result if a reset
  // (Refresh / agent-filter change) superseded it, so a stale page can't
  // append onto the freshly-reset list with the wrong total.
  const genRef = useRef(0);

  // --- Sessions tab (raw transcript) selection -----------------------------
  const [rawSelected, setRawSelected] = useState<RawSessionSummary | null>(null);

  const loadCaptures = useCallback(
    async (mode: "reset" | "more") => {
      let myGen: number;
      if (mode === "more") {
        if (inFlightRef.current) return;
        inFlightRef.current = true;
        myGen = genRef.current;
        setLoadingMore(true);
      } else {
        myGen = ++genRef.current;
        setLoading(true);
        setError(null);
      }
      const offset = mode === "reset" ? 0 : sessionsLenRef.current;
      try {
        const res = await gw.request("observe.sessions.list", {
          limit: TRACE_PAGE_SIZE,
          offset,
          ...(agentFilter ? { agentId: agentFilter } : {}),
        });
        if (myGen !== genRef.current) return; // superseded by a newer reset
        if (res.ok && res.payload) {
          const payload = res.payload as { sessions: SessionSummary[]; total: number };
          setSessions((prev) =>
            mode === "reset"
              ? payload.sessions
              : // Dedup by agentId:fileHash — offset paging over a mutable
                // newest-first list can re-return the boundary capture, and
                // rows are keyed by that pair.
                appendUnique(prev, payload.sessions, (s) => `${s.agentId}:${s.fileHash}`),
          );
          setTotal(payload.total);
        } else if (mode === "reset") {
          const msg = res.error?.message ?? "Unable to list sessions";
          if (/unknown method/i.test(msg)) {
            setError("plugin_not_loaded");
          } else {
            setError(msg);
          }
        }
      } catch (e) {
        if (mode === "reset" && myGen === genRef.current)
          setError(e instanceof Error ? e.message : "Unable to list sessions");
      } finally {
        if (mode === "more") {
          inFlightRef.current = false;
          setLoadingMore(false);
        } else if (myGen === genRef.current) {
          setLoading(false);
        }
      }
    },
    [gw, agentFilter],
  );

  const refresh = useCallback(() => loadCaptures("reset"), [loadCaptures]);
  const loadMore = useCallback(() => loadCaptures("more"), [loadCaptures]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Endless scroll for the Trace capture list. Re-arms when the tab becomes
  // active again (Radix unmounts inactive tab content, so the sentinel node
  // is replaced on return).
  const canLoadMoreTrace = tab === "trace" && !error && sessions.length < total;
  useInfiniteSentinel(traceSentinelRef, traceScrollRef, loadMore, canLoadMoreTrace && !loading);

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

  // Tabs sit in the shell's sticky header, with the title block below them.
  const stickyHeader = (
    <ResponsiveTabHeader>
      <ResponsiveTab active={tab === "trace"} onClick={() => navigate("/admin/observe")}>
        Trace
      </ResponsiveTab>
      <ResponsiveTab
        active={tab === "sessions"}
        onClick={() => navigate("/admin/observe/conversations")}
      >
        Conversations
      </ResponsiveTab>
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      stickyHeader={stickyHeader}
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Activity}
          title="Observe"
          description="Trace captured LLM calls and inspect raw session transcripts: every prompt, tool, message, and token count."
        />
      )}
    >
      <div className="space-y-6">
        <Tabs value={tab} className="w-full">

          {/* ---------------------------------------------------------------
              Trace tab — prompt-capture viewer
              --------------------------------------------------------------- */}
          <TabsContent value="trace" className="mt-6">
            {error === "plugin_not_loaded" ? (
              <Notice tone="warning" accent className="max-w-2xl">
                <NoticeTitle>Runtime plugin not loaded</NoticeTitle>
                <NoticeText>
                  The Observe page needs the <code className="rounded bg-muted px-1.5 py-0.5 text-xs">observe.*</code>{" "}
                  RPCs from the team-orchestration plugin. Rebuild the plugin and restart the runtime, then refresh.
                </NoticeText>
                <NoticeEnd>
                  <Button onClick={() => void refresh()} variant="outline" size="sm" className="rounded-full">
                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                    Retry
                  </Button>
                </NoticeEnd>
              </Notice>
            ) : (
              <div className="space-y-6">
                {/* Toolbar */}
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="secondary" className="shrink-0">
                    {total}
                    <span className="hidden sm:inline">&nbsp;capture{total === 1 ? "" : "s"}</span>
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
                  <Button
                    onClick={() => void refresh()}
                    variant="outline"
                    size="sm"
                    disabled={loading}
                    className="rounded-full px-2 sm:px-3 shrink-0"
                  >
                    <RefreshCw className={cn("w-3.5 h-3.5 sm:mr-1.5", loading && "animate-spin")} />
                    <span className="hidden sm:inline">Refresh</span>
                  </Button>
                </div>

                {/* Two-column grid */}
                <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
                  {/* Capture list */}
                  <Card className="h-fit">
                    <CardHeader>
                      <CardTitle>Captures</CardTitle>
                      <CardDescription>
                        One capture per agent turn. Newest first. Click to inspect the full prompt.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="p-0">
                      {loading && sessions.length === 0 ? (
                        <div className="px-6 py-10 text-sm text-muted-foreground text-center">
                          Loading captures…
                        </div>
                      ) : sessions.length === 0 ? (
                        <div className="px-6 py-10 text-sm text-muted-foreground text-center">
                          No captures yet. They'll appear here automatically once any agent answers a prompt.
                        </div>
                      ) : (
                        <div
                          ref={traceScrollRef}
                          className="divide-y divide-border max-h-[70vh] overflow-y-auto"
                        >
                          {sessions.map((s) => {
                            const isSelected =
                              selected?.agentId === s.agentId && selected?.fileHash === s.fileHash;
                            return (
                              <button
                                key={`${s.agentId}:${s.fileHash}`}
                                type="button"
                                onClick={() => setSelected({ agentId: s.agentId, fileHash: s.fileHash })}
                                className={cn(
                                  "w-full text-left px-3 sm:px-5 py-2.5 sm:py-3 hover:bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] transition-colors",
                                  isSelected && "bg-[color-mix(in_srgb,hsl(var(--brand-icon))_12%,hsl(var(--card)))]",
                                )}
                              >
                                <div className="flex items-center gap-2 mb-0.5 sm:mb-1">
                                  <span className="text-sm font-semibold truncate flex-1 text-foreground">
                                    {s.agentId}
                                  </span>
                                  {s.isLatest && (
                                    <Badge
                                      variant="outline"
                                      className="text-[10px] h-4 px-1.5 font-medium shrink-0"
                                    >
                                      LATEST
                                    </Badge>
                                  )}
                                  <span className="text-[11px] text-muted-foreground shrink-0">
                                    {timeAgo(s.capturedAt)}
                                  </span>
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
                          {sessions.length < total && (
                            <div
                              ref={traceSentinelRef}
                              className="flex items-center justify-center py-3"
                            >
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void loadMore()}
                                disabled={loadingMore}
                                className="text-xs text-muted-foreground"
                              >
                                {loadingMore ? "Loading…" : `Load more (${sessions.length} of ${total})`}
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Capture detail */}
                  <div className="space-y-6">
                    {!selected ? (
                      <Card>
                        <CardContent className="py-16 text-center text-sm text-muted-foreground">
                          Select a capture from the left to inspect its captured prompt.
                        </CardContent>
                      </Card>
                    ) : captureLoading ? (
                      <Card>
                        <CardContent className="py-10 text-sm text-muted-foreground text-center">
                          Loading capture…
                        </CardContent>
                      </Card>
                    ) : !capture ? (
                      <Card>
                        <CardContent className="py-10 text-sm text-muted-foreground text-center">
                          No data for this capture.
                        </CardContent>
                      </Card>
                    ) : (
                      <>
                        {/* Conversation metadata card */}
                        <Card>
                          <CardHeader>
                            <CardTitle>Conversation</CardTitle>
                            <CardDescription>
                              <span className="font-mono break-all">
                                {capture.sessionKey ?? "(no sessionKey)"}
                              </span>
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
                                <div className="mt-1 font-mono text-foreground">
                                  {capture.historyCount} turns
                                </div>
                              </div>
                              <div>
                                <div className="text-xs text-muted-foreground">Input tokens</div>
                                <div className="mt-1 font-mono text-foreground">
                                  {fmtTokens(capture.inputTokens ?? null)}
                                </div>
                              </div>
                              <div>
                                <div className="text-xs text-muted-foreground">Output tokens</div>
                                <div className="mt-1 font-mono text-foreground">
                                  {fmtTokens(capture.outputTokens ?? null)}
                                </div>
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
                              <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))] p-3 rounded-md max-h-[40vh] overflow-y-auto">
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
                              <pre className="text-xs whitespace-pre-wrap break-words text-foreground font-mono bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))] p-3 rounded-md max-h-[60vh] overflow-y-auto">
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
                                        <div className="text-xs font-semibold text-muted-foreground mb-1">
                                          Description
                                        </div>
                                        <p className="text-sm text-foreground">
                                          {t.description || "(no description)"}
                                        </p>
                                      </div>
                                      <div>
                                        <div className="text-xs font-semibold text-muted-foreground mb-1">
                                          Schema
                                        </div>
                                        <pre className="text-xs font-mono bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))] p-3 rounded-md overflow-x-auto">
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
            )}
          </TabsContent>

          {/* Conversations tab — full raw transcript viewer, shared with
              /debug/sessions. The page owns scrolling. */}
          <TabsContent value="sessions" className="mt-6">
            {rawSelected ? (
              <SessionDetailView session={rawSelected} onBack={() => setRawSelected(null)} />
            ) : (
              <SessionList onSelect={setRawSelected} />
            )}
          </TabsContent>
        </Tabs>
      </div>
    </PageShell>
  );
}
