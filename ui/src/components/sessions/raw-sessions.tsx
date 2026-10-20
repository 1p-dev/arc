import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";
import { appendUnique, cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { AgentPicker } from "@/components/AgentPicker";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { rankAgentsByUsage, useAgentUsage } from "@/hooks/useAgentUsage";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { useAgentList } from "@/monitors/hooks";
import { listProjectMemberIds } from "@/monitors/projects";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { chatPreviewText } from "@/lib/chat-preview-text";

/**
 * Raw sessions viewer — the full-transcript inspector.
 *
 * The heavy inner components (`SessionList`, `SessionDetailView`) are shared
 * by both the standalone `/debug/sessions` page and the "Sessions" tab on
 * `/admin/observe`. They read the real runtime session store and transcripts
 * (`session_index.list` / `session_index.search` / `debug.session.read`) and
 * render every transcript record with its raw metadata (usage, model, stop reason, provenance,
 * system-entry data, tool calls).
 *
 * The page owns scrolling. IntersectionObserver sentinels auto-load the next
 * window as the user reaches the bottom. The transcript is still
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
  projectId?: string;
  title?: string | null;
  titleSource?: string | null;
  kind?: string | null;
  messageCount?: number;
  durationMs?: number | null;
  lastText?: string | null;
  lastTextAt?: string | null;
  createdAt?: string;
  label?: string;
  model?: string | null;
  modelProvider?: string | null;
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
  /** System entry (role "system-entry"): the typed playerOneSystem metadata. */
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

function MetadataDisclosure({
  title,
  data,
}: {
  title: string;
  data: Record<string, unknown>;
}) {
  const entries = Object.entries(data).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return null;
  return (
    <details className="border-b border-border/60 py-2">
      <summary className="cursor-pointer select-none text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {title} <span className="font-normal text-muted-foreground">({entries.length} fields)</span>
      </summary>
      <dl className="mt-2 divide-y divide-border/50 border-y border-border/50 text-xs">
        {entries.map(([key, value]) => (
          <div key={key} className="grid gap-1 py-2 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-4">
            <dt className="font-mono text-[11px] text-muted-foreground">{key}</dt>
            <dd className="min-w-0 text-foreground">
              {value !== null && typeof value === "object" ? (
                <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                  {JSON.stringify(value, null, 2)}
                </pre>
              ) : (
                <span className="break-all font-mono text-[11px]">{value === null ? "null" : String(value)}</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function RawJsonDisclosure({
  title = "Raw JSON",
  value,
}: {
  title?: string;
  value: unknown;
}) {
  const raw = useMemo(() => JSON.stringify(value, null, 2), [value]);
  return (
    <details className="border-b border-border/60 py-2">
      <summary className="cursor-pointer select-none text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {title}
      </summary>
      <div className="mt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void navigator.clipboard.writeText(raw)}
          className="mb-2 h-7 px-2 text-xs"
        >
          <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
          Copy JSON
        </Button>
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words border-y border-border/50 bg-muted/20 p-3 font-mono text-[11px] text-foreground">
          {raw}
        </pre>
      </div>
    </details>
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
const ALL_AGENTS_SCOPE = "__all_agents__";

function sessionTitle(session: SessionSummary): string {
  return chatTitleOrDefault(session.title, session.label);
}

/**
 * The chat's last line as a person reads it. "No messages yet" only when there
 * is no last line at all: a line that cleans to nothing (a system entry, a
 * silent control event) leaves the description empty rather than untrue.
 */
function sessionDescription(session: SessionSummary): string {
  if (!session.lastText?.trim()) return "No messages yet";
  return chatPreviewText(session.lastText, { cardAnswers: true }).replace(/\s+/g, " ");
}

function chatPath(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

export function SessionList({
  onSelect,
}: {
  onSelect: (s: SessionSummary) => void;
}) {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const {
    projects,
    ready: projectScopeReady,
    scopeProjectId,
  } = useProject();
  const requestScopeKey = !projectScopeReady
    ? "pending"
    : scopeProjectId === undefined
      ? "all-projects"
      : `project:${scopeProjectId}`;
  const agents = useAgentList();
  const { usage: agentUsage } = useAgentUsage();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [agentScope, setAgentScope] = useState(ALL_AGENTS_SCOPE);
  const [projectAgentIds, setProjectAgentIds] = useState<Set<string> | null>(
    () => scopeProjectId === undefined ? null : new Set(),
  );
  const [projectAgentsLoading, setProjectAgentsLoading] = useState(
    scopeProjectId !== undefined,
  );
  const [loadedProjectAgentScopeKey, setLoadedProjectAgentScopeKey] = useState(
    projectScopeReady && scopeProjectId === undefined ? requestScopeKey : "",
  );
  const sentinelRef = useRef<HTMLDivElement>(null);
  const inFlightRef = useRef(false);
  const nextOffsetRef = useRef(0);
  const genRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!projectScopeReady) {
      setProjectAgentIds(new Set());
      setProjectAgentsLoading(true);
      return;
    }
    if (scopeProjectId === undefined) {
      setProjectAgentIds(null);
      setLoadedProjectAgentScopeKey(requestScopeKey);
      setProjectAgentsLoading(false);
      return;
    }
    if (status !== "connected") return;

    let current = true;
    setProjectAgentsLoading(true);
    setProjectAgentIds(new Set());
    void listProjectMemberIds(gw, scopeProjectId, "agent")
      .then(({ entityIds }) => {
        if (current) {
          setProjectAgentIds(new Set(entityIds));
          setLoadedProjectAgentScopeKey(requestScopeKey);
        }
      })
      .catch(() => {
        // Do not fail open here: showing agents from another project would make
        // the local filter misleading. The all-agents scope remains available.
        if (current) {
          setProjectAgentIds(new Set());
          setLoadedProjectAgentScopeKey(requestScopeKey);
        }
      })
      .finally(() => {
        if (current) setProjectAgentsLoading(false);
      });

    return () => {
      current = false;
    };
  }, [gw, projectScopeReady, requestScopeKey, scopeProjectId, status]);

  const [renderScopeKey, setRenderScopeKey] = useState(requestScopeKey);
  if (renderScopeKey !== requestScopeKey) {
    genRef.current += 1;
    inFlightRef.current = false;
    nextOffsetRef.current = 0;
    setRenderScopeKey(requestScopeKey);
    setSessions([]);
    setTotal(null);
    setHasMore(false);
    setLoading(true);
    setLoadingMore(false);
  }
  const projectAgentScopeReady = loadedProjectAgentScopeKey === requestScopeKey;
  const requestAgentScope = projectAgentScopeReady
    && (
      agentScope === ALL_AGENTS_SCOPE
      || projectAgentIds === null
      || projectAgentIds.has(agentScope)
    )
    ? agentScope
    : ALL_AGENTS_SCOPE;

  const loadPage = useCallback(async (mode: "reset" | "more") => {
    if (!projectScopeReady || !projectAgentScopeReady) return;
    if (mode === "more" && inFlightRef.current) return;
    const myGen = mode === "reset" ? ++genRef.current : genRef.current;
    if (mode === "reset") {
      inFlightRef.current = false;
      nextOffsetRef.current = 0;
      setLoading(true);
      setError(null);
    } else {
      inFlightRef.current = true;
      setLoadingMore(true);
    }

    const offset = mode === "reset" ? 0 : nextOffsetRef.current;
    const params: Record<string, unknown> = {
      limit: PAGE_SIZE,
      offset,
      orderBy: "lastTextAt",
      order: "desc",
    };
    if (requestAgentScope !== ALL_AGENTS_SCOPE) params.agentId = requestAgentScope;
    if (scopeProjectId !== undefined) params.projectId = scopeProjectId;
    if (debouncedQuery) params.query = debouncedQuery;

    try {
      const response = await gw.request(
        debouncedQuery ? "session_index.search" : "session_index.list",
        params,
      );
      if (myGen !== genRef.current) return;
      if (!response.ok || !response.payload) {
        setError(response.error?.message ?? "Unable to load conversations");
        return;
      }
      const payload = response.payload as { sessions?: SessionSummary[]; total?: number };
      const incoming = payload.sessions ?? [];
      nextOffsetRef.current = offset + incoming.length;
      setSessions((previous) =>
        mode === "reset"
          ? incoming
          : appendUnique(previous, incoming, (session) => session.sessionKey),
      );
      const nextTotal = debouncedQuery ? null : (payload.total ?? incoming.length);
      setTotal(nextTotal);
      setHasMore(
        debouncedQuery
          ? incoming.length === PAGE_SIZE
          : nextOffsetRef.current < nextTotal,
      );
    } catch (cause) {
      if (myGen === genRef.current) {
        setError(cause instanceof Error ? cause.message : "Unable to load conversations");
      }
    } finally {
      if (mode === "more" && myGen === genRef.current) {
        inFlightRef.current = false;
        setLoadingMore(false);
      } else if (myGen === genRef.current) {
        setLoading(false);
      }
    }
  }, [debouncedQuery, gw, projectAgentScopeReady, projectScopeReady, requestAgentScope, scopeProjectId]);

  const load = useCallback(() => loadPage("reset"), [loadPage]);
  const loadMore = useCallback(() => loadPage("more"), [loadPage]);

  useEffect(() => {
    if (status === "connected" && projectScopeReady && projectAgentScopeReady) void load();
  }, [status, load, projectAgentScopeReady, projectScopeReady]);

  useInfiniteSentinel(sentinelRef, null, loadMore, hasMore && !loading && !loadingMore);

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const agentById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  const projectAgents = useMemo(
    () => projectAgentScopeReady
      ? rankAgentsByUsage(
          projectAgentIds === null
            ? agents
            : agents.filter((agent) => projectAgentIds.has(agent.id)),
          agentUsage,
          ["main", "general", "passthrough"],
        )
      : [],
    [agentUsage, agents, projectAgentIds, projectAgentScopeReady],
  );
  useEffect(() => {
    if (
      agentScope !== ALL_AGENTS_SCOPE
      && projectAgentIds !== null
      && !projectAgentsLoading
      && !projectAgentIds.has(agentScope)
    ) {
      setAgentScope(ALL_AGENTS_SCOPE);
    }
  }, [agentScope, projectAgentIds, projectAgentsLoading]);

  return (
    <div className="min-w-0">
      <div className="grid gap-2 border-b border-border py-3 sm:grid-cols-[minmax(16rem,1fr)_minmax(10rem,13rem)_auto]">
        <div className="relative min-w-0">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search titles and messages…"
            aria-label="Search conversations"
            className="h-8 pl-9 pr-8 text-sm"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear conversation search"
              className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
        </div>
        <AgentPicker
          agents={projectAgents}
          value={requestAgentScope}
          onChange={setAgentScope}
          disabled={!projectScopeReady || !projectAgentScopeReady || projectAgentsLoading}
          placeholder="All agents"
          triggerClassName="h-8"
          specialOption={{
            value: ALL_AGENTS_SCOPE,
            label: "All agents",
            hint: "Conversations from every agent",
          }}
        />
        <Button
          variant="ghost"
          size="icon"
          onClick={() => void load()}
          disabled={loading}
          className="h-8 w-8 justify-self-end"
          aria-label="Refresh conversations"
          title="Refresh conversations"
        >
          <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3 py-2 text-xs text-muted-foreground">
        <span aria-live="polite">
          {loading
            ? "Loading conversations…"
            : total == null
              ? `${formatNumber(sessions.length)} search result${sessions.length === 1 ? "" : "s"} loaded`
              : `${formatNumber(sessions.length)} of ${formatNumber(total)} conversations`}
        </span>
        {(agentScope !== ALL_AGENTS_SCOPE || debouncedQuery) ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => {
              setQuery("");
              setDebouncedQuery("");
              setAgentScope(ALL_AGENTS_SCOPE);
            }}
          >
            Clear filters
          </Button>
        ) : null}
      </div>

      <div className="hidden grid-cols-[minmax(0,1fr)_minmax(9rem,0.35fr)_5rem_7rem_6rem] gap-4 border-y border-border bg-muted/20 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground lg:grid">
        <span>Conversation</span>
        <span>Agent / project</span>
        <span className="text-right">Messages</span>
        <span className="text-right">Tokens</span>
        <span className="text-right">Updated</span>
      </div>

      {loading && sessions.length === 0 ? (
        <div aria-label="Loading conversations">
          {Array.from({ length: 8 }).map((_, index) => (
            <div key={index} className="grid min-h-16 grid-cols-[minmax(0,1fr)_6rem] items-center gap-4 border-b border-border/60 px-3 py-2 lg:grid-cols-[minmax(0,1fr)_minmax(9rem,0.35fr)_5rem_7rem_6rem]">
              <div className="space-y-1.5">
                <Skeleton className="h-4 w-2/5" />
                <Skeleton className="h-3 w-4/5" />
              </div>
              <Skeleton className="hidden h-7 w-28 lg:block" />
              <Skeleton className="hidden h-4 w-8 justify-self-end lg:block" />
              <Skeleton className="hidden h-4 w-14 justify-self-end lg:block" />
              <Skeleton className="h-4 w-14 justify-self-end" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="border-b border-border py-10 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      ) : sessions.length === 0 ? (
        <div className="border-b border-border py-12 text-center text-sm text-muted-foreground">
          {debouncedQuery ? "No conversations match this search." : "No conversations match these filters."}
        </div>
      ) : (
        <div>
          {sessions.map((session) => {
            const title = sessionTitle(session);
            const updatedAt = session.lastTextAt || session.updatedAt;
            const agent = agentById.get(session.agentId);
            const project = session.projectId ? projectById.get(session.projectId) : undefined;
            const agentName = agent?.name || session.agentId || "Unknown agent";
            const projectName = project?.name || session.projectId || "No project";
            const description = sessionDescription(session);
            return (
              <div key={session.sessionKey} className="relative border-b border-border/60">
                <button
                  type="button"
                  onClick={() => onSelect(session)}
                  aria-label={`Inspect ${title}`}
                  className="grid min-h-16 w-full grid-cols-[minmax(0,1fr)_6rem] items-center gap-4 px-3 py-2 pr-11 text-left transition-colors hover:bg-muted/35 focus-visible:z-10 lg:grid-cols-[minmax(0,1fr)_minmax(9rem,0.35fr)_5rem_7rem_6rem]"
                >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">{title}</div>
                  <div className="truncate text-xs text-muted-foreground" title={description || undefined}>
                    {description}
                  </div>
                  <div className="mt-1 flex min-w-0 items-center gap-2 text-[10px] text-muted-foreground lg:hidden">
                    <span className="truncate">{agentName}</span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{projectName}</span>
                    <span aria-hidden="true">·</span>
                    <span className="shrink-0 tabular-nums">{formatNumber(session.messageCount)} msg</span>
                    <span aria-hidden="true">·</span>
                    <span className="shrink-0 tabular-nums">{formatNumber(session.totalTokens)} tok</span>
                  </div>
                </div>
                <div className="hidden min-w-0 lg:block">
                  <div className="truncate text-xs text-foreground">{agentName}</div>
                  <div className="truncate text-[10px] text-muted-foreground">{projectName}</div>
                </div>
                <span className="hidden text-right text-xs tabular-nums text-foreground lg:block">
                  {formatNumber(session.messageCount)}
                </span>
                <span className="hidden text-right text-xs tabular-nums text-foreground lg:block">
                  {formatNumber(session.totalTokens)}
                </span>
                <time
                  dateTime={updatedAt}
                  title={new Date(updatedAt).toLocaleString("en-GB")}
                  className="text-right text-xs tabular-nums text-muted-foreground"
                >
                  {relativeTime(updatedAt)}
                </time>
                </button>
                <Link
                  to={chatPath(session.sessionKey)}
                  aria-label={`Open ${title} in chat`}
                  title="Open chat"
                  className="absolute right-2 top-1/2 z-10 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </div>
            );
          })}
        </div>
      )}

      {hasMore ? (
        <div ref={sentinelRef} className="flex items-center justify-center py-4">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="text-xs text-muted-foreground"
          >
            {loadingMore ? "Loading more…" : "Load more conversations"}
          </Button>
        </div>
      ) : null}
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
  const rawRecord = msg.raw && typeof msg.raw === "object"
    ? msg.raw as Record<string, unknown>
    : null;
  const recordSubtype = typeof rawRecord?.customType === "string"
    ? rawRecord.customType
    : msg.type && msg.type !== msg.role
      ? msg.type
      : null;
  const contentId = `transcript-record-${msg.index}`;

  const copyContent = useCallback(() => {
    navigator.clipboard.writeText(text);
  }, [text]);

  return (
    <div className="border-b border-border/40 hover:bg-muted/30 transition-colors">
      {/* Header row */}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        aria-controls={contentId}
        className="w-full text-left flex items-center gap-2 px-4 py-2"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <span className="text-[11px] text-muted-foreground font-mono w-8 shrink-0">
          #{msg.index}
        </span>
        <span
          className={`text-[11px] px-1.5 py-0.5 rounded font-medium shrink-0 ${roleBadgeColour(msg.role)}`}
        >
          {msg.role ?? "?"}
        </span>
        {recordSubtype ? (
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {recordSubtype}
          </span>
        ) : null}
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
        <div id={contentId} className="px-4 pb-3 sm:ml-[60px]">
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
              Continuation checkpoint. The model receives it before the recent conversation
              retained verbatim. Together they replace the older history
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
                  label="Legacy forwarding flag"
                  value={`${msg.system.forwardToModel} (ignored)`}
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
          <div className="mt-2">
            <RawJsonDisclosure title="Raw transcript record" value={msg.raw ?? msg} />
          </div>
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
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string | null>(null);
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
      if (first) {
        setLoading(true);
        setError(null);
      }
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
        } else {
          setError(res.error?.message ?? "Failed to load conversation");
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Failed to load conversation");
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
    setError(null);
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
        const raw = m.raw == null ? "" : JSON.stringify(m.raw).toLowerCase();
        return (
          text.includes(lc) ||
          raw.includes(lc) ||
          m.role?.toLowerCase().includes(lc) ||
          m.system?.type?.toLowerCase().includes(lc) ||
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
    null,
    loadNext,
    hasMore && !hasActiveFilter && !loading,
  );

  if (loading && messages.length === 0) {
    return (
      <div className="space-y-3 py-3">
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
        <p className="text-muted-foreground">{error ?? "Failed to load conversation."}</p>
      </div>
    );
  }

  const rawSessionMetadata = { ...meta } as Partial<SessionDetail>;
  delete rawSessionMetadata.messages;
  delete rawSessionMetadata.systemPrompt;

  return (
    <div className="min-w-0">
      {/* Header */}
      <div className="space-y-3 border-b border-border py-3">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="h-7 px-2"
          >
            <ArrowLeft className="w-4 h-4" />
          </Button>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {sessionTitle(session)}
          </span>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" asChild>
            <Link to={chatPath(session.sessionKey)}>
              Open chat
              <ExternalLink className="ml-1 h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={reload}
            className="h-7 px-2"
            aria-label="Reload conversation"
            title="Reload conversation"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
          </Button>
        </div>

        {/* Metadata — proper key/value grid instead of inline flex-wrap.
            Long collections (Loaded tools, Loaded skills) collapse into
            <details> so they don't dominate the panel above the message
            list. Two cols on mobile, four on desktop. */}
        <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs sm:ml-9 sm:grid-cols-3 lg:grid-cols-4">
          <MetaCell label="Session key" value={session.sessionKey} mono className="col-span-2 lg:col-span-4" />
          {session.sessionId && (
            <MetaCell label="Session ID" value={session.sessionId} mono className="col-span-2" />
          )}
          <MetaCell label="Agent" value={session.agentId} mono />
          {session.projectId ? <MetaCell label="Project" value={session.projectId} mono /> : null}
          <MetaCell label="Model" value={session.model ?? "—"} />
          {(session.modelProvider || session.provider) && (
            <MetaCell label="Provider" value={session.modelProvider || session.provider || "—"} />
          )}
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
        <div className="sm:ml-9">
          <MetadataDisclosure title="Session index metadata" data={session as unknown as Record<string, unknown>} />
          {meta.meta ? <MetadataDisclosure title="Runtime session metadata" data={meta.meta} /> : null}
          {meta.tokenBreakdown ? (
            <MetadataDisclosure title="Token analysis" data={meta.tokenBreakdown} />
          ) : null}
          {meta.systemPrompt != null ? (
            <details className="border-b border-border/60 py-2">
              <summary className="cursor-pointer select-none text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                System prompt <span className="font-normal text-muted-foreground">({formatNumber(meta.systemPromptLength)} characters)</span>
              </summary>
              <div className="mt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void navigator.clipboard.writeText(meta.systemPrompt ?? "")}
                  className="mb-2 h-7 px-2 text-xs"
                >
                  <Copy className="mr-1 h-3 w-3" aria-hidden="true" />
                  Copy prompt
                </Button>
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words border-y border-border/50 bg-muted/20 p-3 font-mono text-[11px] text-foreground">
                  {meta.systemPrompt || "(empty)"}
                </pre>
              </div>
            </details>
          ) : null}
          <RawJsonDisclosure
            value={{
              sessionIndex: session,
              gatewaySession: rawSessionMetadata,
            }}
          />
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
        <div className="space-y-2 sm:ml-9">
          <div className="relative w-full sm:max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search loaded records…"
              aria-label="Search loaded transcript records"
              className="h-8 pl-8 pr-8 text-xs"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="Clear transcript search"
                className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 overflow-x-auto scrollbar-none">
            <button
              type="button"
              onClick={() => setRoleFilter(null)}
              aria-pressed={roleFilter === null}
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
                type="button"
                key={role}
                onClick={() =>
                  setRoleFilter(roleFilter === role ? null : role)
                }
                aria-pressed={roleFilter === role}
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

      <div>
        {filteredMessages.map((msg, i) => (
          <MessageRow
            key={msg.index}
            msg={msg}
            prevTimestamp={i > 0 ? filteredMessages[i - 1].timestamp : undefined}
          />
        ))}
        {filteredMessages.length === 0 && (
          <div className="p-8 text-center text-muted-foreground text-sm">
            No transcript records match the current filter.
          </div>
        )}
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
                ? "Loading more records…"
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
    </div>
  );
}
