import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowLeft,
  Braces,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { appendUnique, cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";

/**
 * Raw sessions viewer — the full-transcript inspector.
 *
 * The heavy inner components (`SessionList`, `SessionDetailView`) are shared
 * by both the standalone `/debug/sessions` page and the "Sessions" tab on
 * `/manage/observe`. They read the real gateway session store and transcripts
 * (`debug.session.list` / `debug.session.read`) and render every message with
 * its raw per-message metadata (usage, model, stop reason, provenance,
 * system-entry data, tool calls).
 *
 * Both lists are endless-scroll: an IntersectionObserver sentinel auto-loads
 * the next window as the user reaches the bottom. The transcript is still
 * fetched in `DETAIL_PAGE_SIZE` windows on the backend (the system prompt and
 * whole-file token analysis are only fetched on the first window) — the
 * windows are just stitched together in the UI instead of paged with buttons.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionSummary {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  label?: string;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  spawnedBy?: string;
  spawnDepth?: number;
  /** Tools the agent has loaded via tools_load this session. */
  loadedTools?: string[];
  /** Skills pinned via skills_load(persistent: true) this session. */
  loadedSkills?: string[];
  updatedAt: string;
}

interface TranscriptMessage {
  index: number;
  role?: string;
  content?: unknown;
  contentLength?: number;
  estimatedTokens?: number;
  toolCalls?: Array<{ id: string; name: string; arguments?: string }>;
  toolCallCount?: number;
  toolCallId?: string;
  toolName?: string;
  timestamp?: string;
  raw?: unknown;
  /** Set to "compaction" for compaction-summary entries. */
  type?: string;
  /** Compaction: id of the first entry kept after the summary. */
  firstKeptEntryId?: string;
  /** Compaction: token count before the summary replaced the history. */
  tokensBefore?: number;
  /** Compaction: true if auto-triggered (hook), false/undefined if manual. */
  fromHook?: boolean;
  /** System entry (role "system-entry"): the typed openclawSystem metadata. */
  system?: {
    type?: string;
    severity?: string;
    forwardToModel?: boolean;
    rollupKey?: string;
    data?: Record<string, unknown>;
  };
  /** System entry: the provider-legal role it is stored under (usually "user"). */
  storedRole?: string;
  /** Real per-message token usage from the provider (assistant messages). */
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
  };
  model?: string;
  provider?: string;
  api?: string;
  stopReason?: string;
  provenance?: string;
  idempotencyKey?: string;
}

interface SessionDetail {
  sessionKey: string;
  sessionId: string;
  model?: string;
  provider?: string;
  transcriptFile?: string;
  transcriptBytes?: number;
  totalMessages: number;
  showing: number;
  offset: number;
  messages: TranscriptMessage[];
  systemPrompt?: string;
  systemPromptLength?: number;
  systemPromptEstimatedTokens?: number;
  tokenBreakdown?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function MetaCell({
  label,
  value,
  mono,
  className,
}: {
  label: string;
  value: string;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/80">{label}</div>
      <div className={cn("text-foreground truncate", mono && "font-mono text-[11px]")} title={value}>
        {value}
      </div>
    </div>
  );
}

/** "toolResult" → "Tool result", "user" → "User", etc. */
function prettifyRole(role: string): string {
  if (!role) return role;
  // Split camelCase, then title-case the first word and lowercase the rest.
  const words = role
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);
  return words
    .map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
    .join(" ");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatNumber(n: number | undefined): string {
  if (n == null) return "-";
  return n.toLocaleString();
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function contentToString(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object" && "type" in c && (c as { type: unknown }).type === "text") {
          const txt = (c as { text?: unknown }).text;
          if (typeof txt === "string") return txt;
        }
        return JSON.stringify(c);
      })
      .join("\n");
  }
  return JSON.stringify(content, null, 2);
}

function roleBadgeColour(role?: string): string {
  switch (role) {
    case "system":
      return "bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-brand-icon";
    case "user":
      return "bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300";
    case "assistant":
      return "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300";
    case "tool":
      return "bg-orange-100 text-[hsl(var(--status-warn))] dark:bg-orange-900/40 dark:text-[hsl(var(--status-warn))]";
    case "compaction":
      return "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300";
    case "system-entry":
      return "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300";
    default:
      return "bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300";
  }
}

/** Compact "in/out (+cache)" summary of real provider usage on a message. */
function formatUsage(usage: NonNullable<TranscriptMessage["usage"]>): string {
  const parts: string[] = [];
  if (usage.input != null) parts.push(`${formatNumber(usage.input)} in`);
  if (usage.output != null) parts.push(`${formatNumber(usage.output)} out`);
  const cache = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (cache > 0) parts.push(`${formatNumber(cache)} cache`);
  return parts.join(" / ");
}

// ---------------------------------------------------------------------------
// Session List View
// ---------------------------------------------------------------------------

const PAGE_SIZE = 50;

export function SessionList({
  onSelect,
}: {
  onSelect: (s: SessionSummary) => void;
}) {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilter] = useState("");
  const [agentFilter, setAgentFilter] = useState("");
  const [showRawJson, setShowRawJson] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // Guards the endless-scroll sentinel from firing overlapping fetches for the
  // same offset before setSessions has applied.
  const inFlightRef = useRef(false);
  const sessionsLenRef = useRef(0);
  useEffect(() => {
    sessionsLenRef.current = sessions.length;
  }, [sessions.length]);
  // Bumped on every reset (load). An in-flight loadMore captures the current
  // generation and drops its result if a reset superseded it in the meantime,
  // so a stale page can't append onto a freshly-reset list.
  const genRef = useRef(0);

  const buildParams = useCallback(
    (offset: number) => {
      const p: Record<string, unknown> = { limit: PAGE_SIZE, offset };
      if (agentFilter) p.agentId = agentFilter;
      return p;
    },
    [agentFilter],
  );

  const load = useCallback(async () => {
    const myGen = ++genRef.current;
    inFlightRef.current = false;
    setLoading(true);
    try {
      const res = await gw.request("debug.session.list", buildParams(0));
      if (myGen !== genRef.current) return; // superseded by a newer reset
      if (res.ok) {
        const payload =
          typeof res.payload === "string"
            ? JSON.parse(res.payload)
            : res.payload;
        const data =
          payload?.sessions ?? (Array.isArray(payload) ? payload : []);
        setSessions(data);
        setTotal(payload?.total ?? data.length);
      }
    } catch {
      /* ignore */
    } finally {
      if (myGen === genRef.current) setLoading(false);
    }
  }, [gw, buildParams]);

  const loadMore = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const myGen = genRef.current;
    setLoadingMore(true);
    try {
      const res = await gw.request(
        "debug.session.list",
        buildParams(sessionsLenRef.current),
      );
      if (myGen !== genRef.current) return; // a reset happened — drop this page
      if (res.ok) {
        const payload =
          typeof res.payload === "string"
            ? JSON.parse(res.payload)
            : res.payload;
        const data: SessionSummary[] =
          payload?.sessions ?? (Array.isArray(payload) ? payload : []);
        // Dedup by sessionKey: offset paging over a mutable newest-first list
        // can re-return the boundary session.
        setSessions((prev) => appendUnique(prev, data, (s) => s.sessionKey));
        setTotal((prev) => payload?.total ?? prev);
      }
    } catch {
      /* ignore */
    } finally {
      inFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [gw, buildParams]);

  useEffect(() => {
    if (status === "connected") load();
  }, [status, load]);

  const filtered = useMemo(() => {
    if (!filter) return sessions;
    const lc = filter.toLowerCase();
    return sessions.filter(
      (s) =>
        s.sessionKey?.toLowerCase().includes(lc) ||
        s.label?.toLowerCase().includes(lc) ||
        s.agentId?.toLowerCase().includes(lc) ||
        s.model?.toLowerCase().includes(lc),
    );
  }, [sessions, filter]);

  // Endless scroll — only while the client-side filter is off (a filter
  // narrows the already-loaded set; auto-paging the server behind it would be
  // surprising). Disabled in raw-JSON mode where the virtualiser isn't mounted.
  const canLoadMore = !filter && !showRawJson && sessions.length < total;
  useInfiniteSentinel(sentinelRef, scrollRef, loadMore, canLoadMore && !loading);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    // Estimate generously — actual height is measured dynamically via
    // measureElement on the row ref, so cards with extra chips (tools,
    // skills, spawn metadata) don't get their bottom row clipped on
    // narrow viewports where content wraps to a fourth line.
    estimateSize: () => 120,
    overscan: 12,
  });

  // Colour-code by agent type (parsed from the sessionKey prefix or agentId).
  const agentTypeStyle = (agentId: string | undefined): { dot: string; chip: string } => {
    const a = (agentId || "").toLowerCase();
    if (a.startsWith("coord")) return { dot: "bg-blue-500", chip: "bg-blue-500/10 text-blue-600 border-blue-200" };
    if (a === "dev" || a.startsWith("dev")) return { dot: "bg-emerald-500", chip: "bg-emerald-500/10 text-emerald-600 border-emerald-200" };
    if (a.startsWith("general")) return { dot: "bg-slate-400", chip: "bg-slate-500/10 text-slate-600 border-slate-200" };
    if (a.startsWith("pass")) return { dot: "bg-amber-500", chip: "bg-amber-500/10 text-amber-600 border-amber-200" };
    if (a.startsWith("qa")) return { dot: "bg-purple-500", chip: "bg-purple-500/10 text-purple-600 border-purple-200" };
    return { dot: "bg-muted-foreground", chip: "bg-muted text-muted-foreground border-border" };
  };

  if (loading) {
    return (
      <div className="flex flex-col h-full">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="px-4 py-4 border-b border-border/50 space-y-3">
            <div className="flex items-center gap-2">
              <Skeleton className="h-6 flex-1 max-w-[480px]" />
              <Skeleton className="h-5 w-20 ml-auto" />
            </div>
            <Skeleton className="h-5 w-[65%]" />
            <div className="flex items-center gap-3">
              <Skeleton className="h-5 w-28" />
              <Skeleton className="h-6 w-32 rounded-full" />
              <Skeleton className="h-5 w-16" />
              <Skeleton className="h-5 w-20" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Filter bar — search on its own full-width row, then the agent
          input + raw/refresh icon buttons + count line up tight underneath.
          The old single-row layout pushed the agent filter and refresh
          buttons past the viewport on mobile. */}
      <div className="flex flex-col gap-2 px-3 sm:px-4 py-2.5 sm:py-3 border-b border-border">
        <div className="relative w-full">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter loaded conversations..."
            className="pl-9 h-9"
          />
          {filter && (
            <button
              onClick={() => setFilter("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Input
            value={agentFilter}
            onChange={(e) => setAgentFilter(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") load(); }}
            placeholder="Agent ID (server)"
            className="h-8 sm:h-9 flex-1 min-w-0 sm:flex-initial sm:w-[160px] text-xs font-mono"
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowRawJson(!showRawJson)}
            className={`shrink-0 h-8 sm:h-9 ${showRawJson ? "bg-muted" : ""}`}
            title="Toggle raw JSON"
          >
            <Braces className="w-4 h-4" />
          </Button>
          <Button variant="ghost" size="sm" onClick={load} className="shrink-0 h-8 sm:h-9" title="Refresh">
            <RefreshCw className="w-4 h-4" />
          </Button>
          <span className="text-[11px] sm:text-xs text-muted-foreground shrink-0 ml-auto">
            {filtered.length} / {total}
          </span>
        </div>
      </div>

      {/* Content */}
      {showRawJson ? (
        <div className="flex-1 overflow-auto p-4">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium text-muted-foreground">
              Raw session list ({filtered.length} sessions)
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigator.clipboard.writeText(JSON.stringify(filtered, null, 2))}
              className="h-6 px-2 text-xs"
            >
              <Copy className="w-3 h-3 mr-1" />
              Copy
            </Button>
          </div>
          <pre className="text-xs font-mono whitespace-pre-wrap break-words bg-muted/50 rounded-xl p-3 border border-border/50">
            {JSON.stringify(filtered, null, 2)}
          </pre>
        </div>
      ) : (
      <div ref={scrollRef} className="flex-1 overflow-auto px-4 py-3">
        <div
          style={{ height: virtualizer.getTotalSize(), position: "relative" }}
        >
          {virtualizer.getVirtualItems().map((vi) => {
            const s = filtered[vi.index];
            const style = agentTypeStyle(s.agentId);
            return (
              <div
                key={vi.key}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vi.start}px)`,
                  paddingBottom: "8px",
                }}
              >
                <button
                  onClick={() => onSelect(s)}
                  className="w-full text-left rounded-lg border border-border bg-card hover:border-primary/40 hover:shadow-sm transition-all px-3 sm:px-4 py-2.5 sm:py-3 flex items-start gap-2.5 sm:gap-3"
                >
                  <span className={`mt-1.5 w-2 h-2 rounded-full ${style.dot} shrink-0`} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-semibold uppercase tracking-wide ${style.chip}`}>
                        {s.agentId || "unknown"}
                      </span>
                      {s.spawnDepth != null && s.spawnDepth > 0 && (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-semibold">
                          depth {s.spawnDepth}
                        </span>
                      )}
                      {s.label && s.label !== s.sessionKey && (
                        <span className="text-xs text-muted-foreground truncate">{s.label}</span>
                      )}
                      <span className="ml-auto text-xs text-muted-foreground shrink-0">
                        {relativeTime(s.updatedAt)}
                      </span>
                    </div>
                    <div className="font-mono text-[13px] truncate text-foreground">{s.sessionKey}</div>
                    <div className="flex items-center gap-2 text-[11px] text-muted-foreground mt-1 flex-wrap">
                      {s.sessionId && (
                        <span className="font-mono opacity-70">id:{s.sessionId.slice(0, 8)}</span>
                      )}
                      {s.model && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 rounded-full">
                          {s.model}
                        </Badge>
                      )}
                      {s.provider && <span className="opacity-70">{s.provider}</span>}
                      {s.totalTokens != null && <span className="tabular-nums">{formatNumber(s.totalTokens)} tok</span>}
                      {s.spawnedBy && <span className="opacity-70">spawn:{s.spawnedBy}</span>}
                      {s.loadedTools && s.loadedTools.length > 0 && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 rounded-full" title={s.loadedTools.join(", ")}>
                          +{s.loadedTools.length} tools
                        </Badge>
                      )}
                      {s.loadedSkills && s.loadedSkills.length > 0 && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 rounded-full" title={s.loadedSkills.join(", ")}>
                          +{s.loadedSkills.length} skills
                        </Badge>
                      )}
                    </div>
                  </div>
                </button>
              </div>
            );
          })}
        </div>
        {/* Endless-scroll sentinel + status. Auto-loads the next page when it
            scrolls into view; falls back to a click if the observer misses. */}
        {canLoadMore && (
          <div
            ref={sentinelRef}
            className="flex items-center justify-center py-4 border-t border-border/50"
          >
            <Button
              variant="ghost"
              size="sm"
              onClick={loadMore}
              disabled={loadingMore}
              className="text-xs text-muted-foreground"
            >
              {loadingMore ? "Loading…" : `Load more (${sessions.length} of ${total})`}
            </Button>
          </div>
        )}
        {filter && sessions.length < total && (
          <div className="py-3 text-center text-[11px] text-muted-foreground">
            Showing {filtered.length} of {sessions.length} loaded. Clear the filter to load more.
          </div>
        )}
      </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Message Row
// ---------------------------------------------------------------------------

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDelta(ms: number): string {
  if (ms < 0) return "";
  if (ms < 1000) return `+${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `+${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = (secs % 60).toFixed(0);
  return `+${mins}m${remSecs}s`;
}

function MessageRow({ msg, prevTimestamp }: { msg: TranscriptMessage; prevTimestamp?: string }) {
  const [expanded, setExpanded] = useState(false);
  // Non-message typed records (session header, model_change, thinking/effort
  // change, other `type: "custom"` events) carry no `content` — fall back to
  // their raw payload so the row isn't blank.
  const text =
    contentToString(msg.content) ||
    (msg.raw != null ? JSON.stringify(msg.raw, null, 2) : "");
  const charCount = text.length;
  const preview = text.slice(0, 200);

  const copyContent = useCallback(() => {
    navigator.clipboard.writeText(text);
  }, [text]);

  return (
    <div className="border-b border-border/40 hover:bg-muted/30 transition-colors">
      {/* Header row */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full text-left flex items-center gap-2 px-4 py-2"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="text-[11px] text-muted-foreground font-mono w-8 shrink-0">
          #{msg.index}
        </span>
        <span
          className={`text-[11px] px-1.5 py-0.5 rounded font-medium shrink-0 ${roleBadgeColour(msg.role)}`}
        >
          {msg.role ?? "?"}
        </span>
        {msg.toolName && (
          <span className="text-[11px] font-mono text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))] shrink-0">
            {msg.toolName}
          </span>
        )}
        {msg.toolCalls && msg.toolCalls.length > 0 && (
          <span className="text-[11px] font-mono text-green-600 dark:text-green-400 shrink-0">
            {msg.toolCalls.map((tc) => tc.name).join(", ")}
          </span>
        )}
        {msg.system?.type && (
          <span className="text-[11px] font-mono text-rose-600 dark:text-rose-400 shrink-0">
            {msg.system.type}
            {msg.system.severity && msg.system.severity !== "info" && ` · ${msg.system.severity}`}
            {msg.system.forwardToModel === false && " · ui-only"}
          </span>
        )}
        <span className="text-xs text-muted-foreground truncate flex-1 font-mono">
          {!expanded && preview}
        </span>
        <span className="text-[10px] text-muted-foreground shrink-0 font-mono">
          {msg.usage ? (
            <>{formatUsage(msg.usage)}</>
          ) : (
            <>
              {formatNumber(charCount)} chars
              {msg.estimatedTokens != null && <> / ~{formatNumber(msg.estimatedTokens)} tok</>}
            </>
          )}
        </span>
        {msg.timestamp && (
          <span className="text-[10px] text-muted-foreground shrink-0 font-mono tabular-nums">
            {formatTime(msg.timestamp)}
            {prevTimestamp && (() => {
              const delta = new Date(msg.timestamp!).getTime() - new Date(prevTimestamp).getTime();
              return delta > 0 ? <span className="opacity-50 ml-1">{formatDelta(delta)}</span> : null;
            })()}
          </span>
        )}
      </button>

      {/* Expanded content */}
      {expanded && (
        <div className="px-4 pb-3 ml-[60px]">
          <div className="flex items-center gap-1 mb-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={copyContent}
              className="h-6 px-2 text-xs"
            >
              <Copy className="w-3 h-3 mr-1" />
              Copy
            </Button>
            <span className="text-[10px] text-muted-foreground">
              {formatNumber(charCount)} characters
              {msg.estimatedTokens != null &&
                ` / ~${formatNumber(msg.estimatedTokens)} estimated tokens`}
            </span>
          </div>
          {msg.role === "compaction" && (
            <div className="text-[11px] text-amber-700 dark:text-amber-300 mb-2">
              Compaction summary — the prompt the model resumes from. It replaces the
              earlier history
              {msg.tokensBefore != null && <> (~{formatNumber(msg.tokensBefore)} tokens before)</>}.
              {" "}
              {msg.fromHook ? "Auto-compaction." : "Manual /compact."}
            </div>
          )}
          {/* Raw per-message metadata -- whatever the transcript record carries. */}
          {(msg.usage || msg.model || msg.stopReason || msg.provenance || msg.system ||
            msg.idempotencyKey) && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1.5 mb-2 text-xs rounded-lg border border-border/50 bg-muted/30 px-3 py-2">
              {msg.model && <MetaCell label="Model" value={msg.model} mono />}
              {msg.provider && <MetaCell label="Provider" value={msg.provider} mono />}
              {msg.api && <MetaCell label="API" value={msg.api} mono />}
              {msg.stopReason && <MetaCell label="Stop reason" value={msg.stopReason} mono />}
              {msg.usage?.input != null && (
                <MetaCell label="Input tok" value={formatNumber(msg.usage.input)} mono />
              )}
              {msg.usage?.output != null && (
                <MetaCell label="Output tok" value={formatNumber(msg.usage.output)} mono />
              )}
              {msg.usage?.cacheRead != null && msg.usage.cacheRead > 0 && (
                <MetaCell label="Cache read" value={formatNumber(msg.usage.cacheRead)} mono />
              )}
              {msg.usage?.cacheWrite != null && msg.usage.cacheWrite > 0 && (
                <MetaCell label="Cache write" value={formatNumber(msg.usage.cacheWrite)} mono />
              )}
              {msg.usage?.totalTokens != null && (
                <MetaCell label="Total tok" value={formatNumber(msg.usage.totalTokens)} mono />
              )}
              {msg.usage?.cost?.total != null && (
                <MetaCell label="Cost" value={`$${msg.usage.cost.total.toFixed(4)}`} mono />
              )}
              {msg.provenance && <MetaCell label="Provenance" value={msg.provenance} mono />}
              {msg.storedRole && <MetaCell label="Stored role" value={msg.storedRole} mono />}
              {msg.system?.type && <MetaCell label="System type" value={msg.system.type} mono />}
              {msg.system?.severity && (
                <MetaCell label="Severity" value={msg.system.severity} mono />
              )}
              {msg.system?.forwardToModel != null && (
                <MetaCell
                  label="Forward to model"
                  value={msg.system.forwardToModel ? "yes" : "no (ui-only)"}
                  mono
                />
              )}
              {msg.system?.rollupKey && (
                <MetaCell label="Rollup key" value={msg.system.rollupKey} mono />
              )}
              {msg.idempotencyKey && (
                <MetaCell label="Idempotency" value={msg.idempotencyKey} mono className="col-span-2" />
              )}
            </div>
          )}
          {msg.system?.data && Object.keys(msg.system.data).length > 0 && (
            <div className="mb-2">
              <div className="text-[11px] font-medium text-muted-foreground mb-1">
                System entry data:
              </div>
              <pre className="text-xs font-mono whitespace-pre-wrap break-words bg-rose-500/5 border border-rose-500/20 rounded-lg p-2 max-h-[300px] overflow-auto">
                {JSON.stringify(msg.system.data, null, 2)}
              </pre>
            </div>
          )}
          <pre className="text-xs font-mono whitespace-pre-wrap break-words bg-muted/50 rounded-xl p-3 max-h-[600px] overflow-auto border border-border/50">
            {text || "(empty summary)"}
          </pre>
          {msg.toolCalls && msg.toolCalls.length > 0 && (
            <div className="mt-2">
              <div className="text-[11px] font-medium text-muted-foreground mb-1">
                Tool calls ({msg.toolCalls.length}):
              </div>
              {msg.toolCalls.map((tc) => (
                <div
                  key={tc.id}
                  className="text-xs font-mono bg-muted/50 rounded p-2 mb-1 border border-border/50"
                >
                  <span className="text-green-600 dark:text-green-400 font-medium">
                    {tc.name}
                  </span>
                  {tc.arguments && (
                    <pre className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
                      {typeof tc.arguments === "string"
                        ? tc.arguments
                        : JSON.stringify(tc.arguments, null, 2)}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Session Detail View
// ---------------------------------------------------------------------------

/** Messages fetched per window of the transcript detail view. */
const DETAIL_PAGE_SIZE = 500;

export function SessionDetailView({
  session,
  onBack,
}: {
  session: SessionSummary;
  onBack: () => void;
}) {
  const gw = useGateway();
  const [meta, setMeta] = useState<SessionDetail | null>(null);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // Endless-scroll bookkeeping: contiguous windows are stitched together, so
  // the next offset is simply the count already loaded. Refs keep the
  // IntersectionObserver callback reading current values without re-arming.
  const inFlightRef = useRef(false);
  const messagesLenRef = useRef(0);
  useEffect(() => {
    messagesLenRef.current = messages.length;
  }, [messages.length]);

  const totalMessages = meta?.totalMessages ?? 0;
  const hasMore = messages.length < totalMessages;

  const loadWindow = useCallback(
    async (offset: number) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const first = offset === 0;
      if (first) setLoading(true);
      else setLoadingMore(true);
      try {
        const res = await gw.request("debug.session.read", {
          sessionKey: session.sessionKey,
          offset,
          limit: DETAIL_PAGE_SIZE,
          // System prompt + whole-transcript token breakdown scan the full
          // file; fetch them once on the first window, not on every window.
          fullSystemPrompt: first,
          tokenAnalysis: first,
          // Raw debug view — surface everything, including non-message typed
          // records (model/effort changes, session header, custom events)
          // that the default messagesOnly filter would drop.
          messagesOnly: false,
        });
        if (res.ok) {
          const payload =
            typeof res.payload === "string"
              ? JSON.parse(res.payload)
              : res.payload;
          const p = payload as SessionDetail;
          const incoming = p.messages ?? [];
          if (first) {
            setMeta(p);
            setMessages(incoming);
            scrollRef.current?.scrollTo({ top: 0 });
          } else {
            // Keep the first window's system prompt / token analysis; only the
            // total can legitimately grow if the session is still running.
            setMeta((prev) =>
              prev ? { ...prev, totalMessages: p.totalMessages ?? prev.totalMessages } : p,
            );
            // Guard against overlap: append only records past what we hold.
            setMessages((prev) => {
              const have = prev.length ? prev[prev.length - 1].index : -1;
              const fresh = incoming.filter((m) => m.index > have);
              return fresh.length ? [...prev, ...fresh] : prev;
            });
          }
        }
      } catch {
        /* ignore */
      }
      inFlightRef.current = false;
      if (first) setLoading(false);
      else setLoadingMore(false);
    },
    [gw, session.sessionKey],
  );

  // New session (or explicit reload) -> reset and fetch the first window.
  useEffect(() => {
    inFlightRef.current = false;
    setMeta(null);
    setMessages([]);
    setLoading(true);
    void loadWindow(0);
  }, [loadWindow]);

  const reload = useCallback(() => {
    inFlightRef.current = false;
    setMeta(null);
    setMessages([]);
    setLoading(true);
    void loadWindow(0);
  }, [loadWindow]);

  const filteredMessages = useMemo(() => {
    let msgs = messages;
    if (roleFilter) {
      msgs = msgs.filter((m) => m.role === roleFilter);
    }
    if (search) {
      const lc = search.toLowerCase();
      msgs = msgs.filter((m) => {
        const text = contentToString(m.content).toLowerCase();
        return (
          text.includes(lc) ||
          m.toolName?.toLowerCase().includes(lc) ||
          m.toolCalls?.some((tc) => tc.name.toLowerCase().includes(lc))
        );
      });
    }
    return msgs;
  }, [messages, search, roleFilter]);

  // Count by role (over everything loaded so far).
  const roleCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    messages.forEach((m) => {
      const role = m.role ?? "unknown";
      counts[role] = (counts[role] ?? 0) + 1;
    });
    return counts;
  }, [messages]);

  const hasActiveFilter = !!search || !!roleFilter;
  const loadNext = useCallback(() => {
    void loadWindow(messagesLenRef.current);
  }, [loadWindow]);
  // Endless scroll while browsing unfiltered; when a filter is active the
  // narrowed list can be short enough to keep the sentinel on-screen, so we
  // fall back to an explicit "load more" affordance to search deeper.
  useInfiniteSentinel(
    sentinelRef,
    scrollRef,
    loadNext,
    hasMore && !hasActiveFilter && !showRawJson && !loading,
  );

  if (loading && messages.length === 0) {
    return (
      <div className="p-4 space-y-3">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-20 w-full" />
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    );
  }

  if (!meta) {
    return (
      <div className="p-4">
        <Button variant="ghost" onClick={onBack} className="mb-4">
          <ArrowLeft className="w-4 h-4 mr-2" />
          Back
        </Button>
        <p className="text-muted-foreground">Failed to load conversation.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="px-3 sm:px-4 py-2 sm:py-3 border-b border-border space-y-2">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="h-7 px-2"
          >
            <ArrowLeft className="w-4 h-4" />
          </Button>
          <span className="font-medium text-sm truncate">
            {session.label || session.sessionKey}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowRawJson(!showRawJson)}
            className={`ml-auto h-7 px-2 ${showRawJson ? "bg-muted" : ""}`}
            title="Toggle raw JSON"
          >
            <Braces className="w-4 h-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={reload}
            className="h-7 px-2"
          >
            <RefreshCw className="w-4 h-4" />
          </Button>
        </div>

        {/* Metadata — proper key/value grid instead of inline flex-wrap.
            Long collections (Loaded tools, Loaded skills) collapse into
            <details> so they don't dominate the panel above the message
            list. Two cols on mobile, four on desktop. */}
        <div className="ml-0 sm:ml-9 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-3 gap-y-2 text-xs">
          <MetaCell label="Session key" value={session.sessionKey} mono className="col-span-2 lg:col-span-4" />
          {session.sessionId && (
            <MetaCell label="Session ID" value={session.sessionId} mono className="col-span-2" />
          )}
          <MetaCell label="Agent" value={session.agentId} mono />
          <MetaCell label="Model" value={session.model ?? "—"} />
          {session.provider && <MetaCell label="Provider" value={session.provider} />}
          <MetaCell label="Messages" value={String(meta.totalMessages)} />
          {meta.transcriptBytes != null && (
            <MetaCell label="File" value={formatBytes(meta.transcriptBytes)} />
          )}
          {session.totalTokens != null && (
            <MetaCell
              label="Tokens"
              value={`${formatNumber(session.totalTokens)} (${formatNumber(session.inputTokens)} in / ${formatNumber(session.outputTokens)} out)`}
              className="col-span-2"
            />
          )}
          {meta.systemPromptLength != null && (
            <MetaCell
              label="System prompt"
              value={`${formatNumber(meta.systemPromptLength)} chars / ~${formatNumber(meta.systemPromptEstimatedTokens)} tok`}
              className="col-span-2"
            />
          )}
          {session.spawnedBy && <MetaCell label="Spawned by" value={session.spawnedBy} mono />}
          {session.spawnDepth != null && session.spawnDepth > 0 && (
            <MetaCell label="Spawn depth" value={String(session.spawnDepth)} />
          )}
          {session.updatedAt && (
            <MetaCell label="Updated" value={session.updatedAt} className="col-span-2 lg:col-span-3" />
          )}
        </div>
        {(session.loadedTools?.length || session.loadedSkills?.length) ? (
          <div className="ml-0 sm:ml-9 space-y-1 text-xs">
            {session.loadedTools && session.loadedTools.length > 0 && (
              <details className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground select-none">
                  <strong className="text-foreground">Loaded tools ({session.loadedTools.length})</strong>
                </summary>
                <div className="mt-1.5 font-mono text-[11px] break-words text-muted-foreground">
                  {session.loadedTools.join(", ")}
                </div>
              </details>
            )}
            {session.loadedSkills && session.loadedSkills.length > 0 && (
              <details className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground select-none">
                  <strong className="text-foreground">Loaded skills ({session.loadedSkills.length})</strong>
                </summary>
                <div className="mt-1.5 font-mono text-[11px] break-words text-muted-foreground">
                  {session.loadedSkills.join(", ")}
                </div>
              </details>
            )}
          </div>
        ) : null}

        {/* Search + role filter — search on top, role pills + count
            on their own row underneath so on narrow viewports the role
            buttons stop wrapping each label onto two lines (which was
            knocking the row out of alignment). The role row scrolls
            horizontally when it doesn't fit. */}
        <div className="ml-0 sm:ml-9 space-y-2">
          <div className="relative w-full sm:max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search content..."
              className="pl-8 h-8 text-xs"
            />
            {search && (
              <button
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 overflow-x-auto scrollbar-none">
            <button
              onClick={() => setRoleFilter(null)}
              className={`shrink-0 whitespace-nowrap text-[11px] px-2 py-1 rounded transition-colors ${
                roleFilter === null
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              All
            </button>
            {Object.entries(roleCounts).map(([role, count]) => (
              <button
                key={role}
                onClick={() =>
                  setRoleFilter(roleFilter === role ? null : role)
                }
                className={`shrink-0 whitespace-nowrap text-[11px] px-2 py-1 rounded transition-colors ${
                  roleFilter === role
                    ? roleBadgeColour(role)
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {prettifyRole(role)} ({count})
              </button>
            ))}
            <span className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground ml-auto pl-2">
              {filteredMessages.length}
              {hasActiveFilter ? " match" : ""}
              {hasActiveFilter && filteredMessages.length !== 1 ? "es" : ""}
              {" · "}
              {formatNumber(messages.length)} of {formatNumber(totalMessages)} loaded
            </span>
          </div>
        </div>
      </div>

      {/* Content */}
      {showRawJson ? (
        <div ref={scrollRef} className="flex-1 overflow-auto p-4">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium text-muted-foreground">
              Raw session data (summary + loaded transcript window)
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const raw = JSON.stringify({ summary: session, meta, messages }, null, 2);
                navigator.clipboard.writeText(raw);
              }}
              className="h-6 px-2 text-xs"
            >
              <Copy className="w-3 h-3 mr-1" />
              Copy
            </Button>
          </div>
          <pre className="text-xs font-mono whitespace-pre-wrap break-words bg-muted/50 rounded-xl p-3 border border-border/50">
            {JSON.stringify({ summary: session, meta, messages }, null, 2)}
          </pre>
        </div>
      ) : (
        <div ref={scrollRef} className="flex-1 overflow-auto">
          {filteredMessages.map((msg, i) => (
            <MessageRow
              key={msg.index}
              msg={msg}
              prevTimestamp={i > 0 ? filteredMessages[i - 1].timestamp : undefined}
            />
          ))}
          {filteredMessages.length === 0 && (
            <div className="p-8 text-center text-muted-foreground text-sm">
              No messages match the current filter.
            </div>
          )}
          {/* Endless-scroll sentinel (unfiltered) / manual load (filtered).
              The sentinel is also clickable as a fallback if the observer
              misses (e.g. very short windows). */}
          {hasMore && !hasActiveFilter && (
            <div ref={sentinelRef} className="flex items-center justify-center py-4 border-t border-border/40">
              <Button
                variant="ghost"
                size="sm"
                onClick={loadNext}
                disabled={loadingMore}
                className="text-[11px] text-muted-foreground"
              >
                {loadingMore
                  ? "Loading more messages…"
                  : `${formatNumber(messages.length)} of ${formatNumber(totalMessages)} — scroll or click for more`}
              </Button>
            </div>
          )}
          {hasMore && hasActiveFilter && (
            <div className="flex items-center justify-center py-4 border-t border-border/40">
              <Button
                variant="outline"
                size="sm"
                onClick={loadNext}
                disabled={loadingMore}
                className="text-xs"
              >
                {loadingMore
                  ? "Loading…"
                  : `Load more to search (${formatNumber(messages.length)} of ${formatNumber(totalMessages)})`}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
