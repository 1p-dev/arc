import { useMemo, useCallback, useState, useRef, useEffect, useContext } from "react";
import { flushSync } from "react-dom";
import { useSearchParams, useNavigate } from "react-router-dom";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Bot, Briefcase, MessageSquare, Zap, Clock, Users, FileText, Search, Loader2, Sparkles, CalendarDays, X, ChevronDown, ChevronRight, Pin } from "lucide-react";
import { format, isToday, isYesterday, isThisWeek } from "date-fns";
import type { DateRange } from "react-day-picker";
import { useVirtualizer } from "@tanstack/react-virtual";
import PageShell from "@/components/PageShell";
import { SearchQueryInput } from "@/components/shell/ShellSearchField";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useAgentList, useRecentSessions, useInfiniteSessions } from "@/monitors/hooks";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { PublicChatBadge, SearchHitSpeakerChip } from "@/components/search/SearchHitSpeaker";
import { formatSearchSnippet, HighlightedSearchText, stripSearchMarkTags } from "@/components/search/HighlightedSearchText";
import { SEARCH_MATCH_MARK } from "@/components/search/search-mark";
import { SearchError, SearchNoResults, SearchResultsSkeleton, SearchingStatus } from "@/components/search/SearchStates";
import { useJobList, useOperatorInbox, useSearch } from "@/gateway/jobsApi";
import type { SearchHit, SessionIndexRow } from "@/gateway/jobsApi";
import { GatewayContext } from "@/gateway/store";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { isForgeBootstrapMessage } from "@/lib/forgeBootstrap";
import { isHiddenKickoffMessage } from "@/lib/hiddenKickoff";
import { PROGRESS_NOTE_MARKER, splitProgressNotes } from "@/lib/progress-entries";
import {
  chatTitleOrDefault,
  NEW_CHAT_TITLE,
  sessionTitle,
  formatAge,
} from "@/components/session-helpers";
import { chatPreviewText } from "@/lib/chat-preview-text";
import { matchesSessionFilters, type SessionFilterMetadata } from "@/lib/search-session-filters";
import { groupSearchHits, SEARCH_GROUP_VISIBLE_HITS } from "@/lib/search-hit-groups";
import { SEARCH_SCOPES, type SearchScope } from "@/lib/search-scopes";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectScopedAgents } from "@/hooks/useProjectLinks";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { chatRoute, type EntryNavigationLocator } from "@/components/assistant-ui/entry-navigation";

const EMPTY_GROUP_KEYS: ReadonlySet<string> = new Set();

const AGENT_COLOURS = [
  { bg: "bg-sky-100 dark:bg-sky-900/40", text: "text-[hsl(var(--status-running))] dark:text-[hsl(var(--status-running))]", border: "border-t-sky-400" },
  { bg: "bg-teal-100 dark:bg-teal-900/40", text: "text-teal-700 dark:text-teal-300", border: "border-t-teal-400" },
  { bg: "bg-purple-100 dark:bg-purple-900/40", text: "text-brand-icon dark:text-brand-icon", border: "border-t-purple-400" },
  { bg: "bg-amber-100 dark:bg-amber-900/40", text: "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]", border: "border-t-amber-400" },
  { bg: "bg-rose-100 dark:bg-rose-900/40", text: "text-rose-700 dark:text-rose-300", border: "border-t-rose-400" },
  { bg: "bg-emerald-100 dark:bg-emerald-900/40", text: "text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]", border: "border-t-emerald-400" },
  { bg: "bg-indigo-100 dark:bg-indigo-900/40", text: "text-indigo-700 dark:text-indigo-300", border: "border-t-indigo-400" },
  { bg: "bg-orange-100 dark:bg-orange-900/40", text: "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]", border: "border-t-orange-400" },
];

const MSG_COLOURS = [
  "bg-sky-100 text-[hsl(var(--status-running))] dark:bg-sky-900/40 dark:text-[hsl(var(--status-running))]",
  "bg-amber-100 text-[hsl(var(--status-warn))] dark:bg-amber-900/40 dark:text-[hsl(var(--status-warn))]",
  "bg-purple-100 text-brand-icon dark:bg-purple-900/40 dark:text-brand-icon",
  "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300",
  "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300",
];

// A result's type is told by its icon and its label chip, both neutral: a type
// is not a status, so it takes no colour (private-repo/1p/plans/ui-shell/ ruling 7). The
// agent avatars above keep their pastels.
const HIT_TYPE_META: Record<string, { icon: typeof Bot; label: string }> = {
  job: { icon: Briefcase, label: "Job" },
  task: { icon: Zap, label: "Task" },
  workspace_file: { icon: FileText, label: "File" },
  agent: { icon: Bot, label: "Agent" },
  skill: { icon: Sparkles, label: "Skill" },
  session: { icon: MessageSquare, label: "Chat" },
  session_message: { icon: MessageSquare, label: "Message" },
  compaction_report: { icon: Sparkles, label: "Summary" },
};

function timeAgo(value: string | number): string {
  const diff = Date.now() - new Date(value).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

type SearchDisplayText = { text: string; formatted: boolean };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanSessionTitle(hit: SearchHit): SearchDisplayText {
  const formattedSessionTitle = hit._formatted?.session_title;
  const rawSessionTitle = formattedSessionTitle ?? hit.session_title;
  if (rawSessionTitle?.trim()) {
    const plainTitle = formattedSessionTitle ? stripSearchMarkTags(rawSessionTitle) : rawSessionTitle;
    const displayTitle = chatTitleOrDefault(plainTitle);
    if (displayTitle !== NEW_CHAT_TITLE || plainTitle.trim() === NEW_CHAT_TITLE) {
      return { text: rawSessionTitle, formatted: Boolean(formattedSessionTitle) };
    }
  }
  const formattedTitle = hit._formatted?.title;
  const rawTitle = formattedTitle ?? hit.title;
  if (rawTitle?.trim()) {
    const plainTitle = formattedTitle ? stripSearchMarkTags(rawTitle) : rawTitle;
    const displayTitle = chatTitleOrDefault(plainTitle);
    if (displayTitle !== NEW_CHAT_TITLE || plainTitle.trim() === NEW_CHAT_TITLE) {
      return { text: rawTitle, formatted: Boolean(formattedTitle) };
    }
  }
  return { text: NEW_CHAT_TITLE, formatted: false };
}

function hitAgentName(hit: SearchHit): string | undefined {
  const agentId = hit.agent_id ?? parseAgentIdFromKey(hit.session_key ?? hit.source_id ?? "");
  if (!agentId) return undefined;
  return agentId.split(":").at(-1) ?? agentId;
}

function entryLocatorFromHit(hit: SearchHit): EntryNavigationLocator | null {
  const entryId = typeof hit.entry_id === "string" ? hit.entry_id.trim() : "";
  if (!entryId) return null;
  const entryTs = typeof hit.entry_ts === "number" &&
    Number.isSafeInteger(hit.entry_ts) && hit.entry_ts >= 0
    ? hit.entry_ts
    : undefined;
  return {
    entryId,
    ...(entryTs === undefined ? {} : { entryTs }),
  };
}

function hitRoute(hit: SearchHit): string | null {
  switch (hit.type) {
    case "job":
      return `/jobs/${hit.job_id ?? hit.source_id}`;
    case "task":
      return `/jobs/${hit.job_id}`;
    case "agent":
      return `/agents/${hit.agent_id ?? hit.source_id}`;
    case "workspace_file":
      return `/workspaces/${hit.workspace_id}`;
    case "skill":
      return `/skills`;
    case "session":
      return chatRoute(hit.session_key ?? hit.source_id);
    case "session_message":
    case "compaction_report": {
      const locator = entryLocatorFromHit(hit);
      return locator ? chatRoute(hit.session_key ?? hit.source_id, locator) : null;
    }
    default:
      return `/`;
  }
}

function hitTitle(hit: SearchHit): SearchDisplayText {
  if (hit.type === "session" || hit.type === "session_message" || hit.type === "compaction_report") {
    return cleanSessionTitle(hit);
  }
  if (hit._formatted?.title) {
    return { text: hit._formatted.title, formatted: true };
  }
  return { text: hit.title, formatted: false };
}

/**
 * An agent reply's text without its progress notes ("[*] Checking..."), which
 * the chat keeps out of the answer. The index leaves them out from version 8;
 * this covers rows indexed before it rebuilds. Any other hit's text, a file's
 * included, is shown as written.
 */
function withoutProgressNotes(hit: SearchHit, text: string): string {
  if (hit.type !== "session_message" || hit.message_role !== "assistant") return text;
  return text.includes(PROGRESS_NOTE_MARKER) ? splitProgressNotes(text).text : text;
}

function hitBody(hit: SearchHit): SearchDisplayText {
  // Don't leak a hidden bootstrap turn's prose as a body snippet.
  const rawUnformatted = hit.body ?? "";
  if (isHiddenKickoffMessage(rawUnformatted) || isForgeBootstrapMessage(rawUnformatted)) {
    return { text: "", formatted: false };
  }
  const formattedBody = hit._formatted?.body;
  const raw = formattedBody ?? hit.body ?? "";
  const allowMarks = Boolean(formattedBody);
  return {
    text: formatSearchSnippet(withoutProgressNotes(hit, raw), 240, allowMarks),
    formatted: allowMarks,
  };
}

/** Build a date-range MeiliSearch filter using numeric epoch timestamps. */
function buildDateFilter(range: DateRange | undefined): string | undefined {
  if (!range?.from) return undefined;
  const fromTs = Math.floor(range.from.getTime() / 1000);
  // When only 'from' is set (single click), treat as single-day filter
  const toDate = range.to ?? range.from;
  const toTs = Math.floor(toDate.getTime() / 1000) + 86399;
  return `updated_at_ts >= ${fromTs} AND updated_at_ts <= ${toTs}`;
}

// ---------------------------------------------------------------------------
// SERP grouping: group session_message hits under their parent session
// ---------------------------------------------------------------------------

type ChatSerpResult = {
  /** The session hit (if one matched), or a synthetic header from message hits. */
  session: SearchHit | null;
  sessionKey: string;
  /** Matching entry hits for this session, sorted by durable entry time. */
  messages: SearchHit[];
};

function entryHitTime(hit: SearchHit): number {
  if (typeof hit.entry_ts === "number" && Number.isFinite(hit.entry_ts)) return hit.entry_ts;
  const fallback = hit.message_created_at ?? hit.created_at ?? hit.updated_at;
  if (!fallback) return 0;
  const parsed = new Date(fallback).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function displayTurnNo(hit: SearchHit): number | null {
  return typeof hit.turn_no === "number" &&
    Number.isSafeInteger(hit.turn_no) && hit.turn_no > 0
    ? hit.turn_no
    : null;
}

function buildChatSerp(hits: SearchHit[]): ChatSerpResult[] {
  const sessionHits = new Map<string, SearchHit>();
  const messagesByKey = new Map<string, SearchHit[]>();

  for (const hit of hits) {
    const key = hit.session_key ?? hit.source_id ?? "";
    if (hit.type === "session") {
      sessionHits.set(key, hit);
    } else if (hit.type === "session_message" || hit.type === "compaction_report") {
      // Legacy hidden onboarding turns and Forge bootstrap turns are persisted
      // user messages. Never surface them as search hits.
      const body = hit.body ?? "";
      if (hit.type === "session_message" &&
        (isHiddenKickoffMessage(body) || isForgeBootstrapMessage(body))) continue;
      const arr = messagesByKey.get(key) ?? [];
      arr.push(hit);
      messagesByKey.set(key, arr);
    }
  }

  // Collect all unique session keys in the order they appear
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const hit of hits) {
    const key = hit.session_key ?? hit.source_id ?? "";
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(key);
    }
  }

  return ordered.map((key) => ({
    sessionKey: key,
    session: sessionHits.get(key) ?? null,
    messages: (messagesByKey.get(key) ?? []).sort((a, b) => entryHitTime(a) - entryHitTime(b)),
  }));
}

/** The kind of result a hit heads: a chat's hits fold into one result, so each says "Chat", whichever of its messages ranked first. */
function resultLabel(hit: SearchHit): string {
  if (hit.type === "session" || hit.type === "session_message" || hit.type === "compaction_report") return "Chat";
  return (HIT_TYPE_META[hit.type] ?? HIT_TYPE_META.job).label;
}

/** One result's rows are buttons that tint on hover as every list row here does, never by dimming their text; the chips inside step to the page's tone so they stay visible on the tint. */
const RESULT_ROW_CLASS =
  "group -mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1.5 text-left transition-colors enabled:hover:bg-muted disabled:cursor-default";

/** One search result's head row: its title, type, who and when, and the matched text. */
function SearchHitRow({ hit, onOpen }: { hit: SearchHit; onOpen: (hit: SearchHit) => void }) {
  const meta = HIT_TYPE_META[hit.type] ?? HIT_TYPE_META.job;
  const Icon = meta.icon;
  const title = hitTitle(hit);
  const body = hitBody(hit);
  const ts = hit.entry_ts ?? hit.updated_at ?? hit.created_at ?? hit.message_created_at;
  const agentName = (hit.type === "session" || hit.type === "session_message" || hit.type === "compaction_report") ? hitAgentName(hit) : undefined;
  const isMessage = hit.type === "session_message";
  const turnNo = displayTurnNo(hit);
  const canNavigate = hitRoute(hit) !== null;
  const hasMeta = Boolean(
    (isMessage && (hit.speaker || hit.message_role)) || hit.public_chat || turnNo !== null || agentName || ts,
  );

  return (
    <button onClick={() => onOpen(hit)} disabled={!canNavigate} className={RESULT_ROW_CLASS}>
      {/* Title first, meta below: same reasoning as the chat
          results -- readers scan for the title, not who/when. */}
      <div className="flex items-start gap-1.5">
        <Icon className="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <div className={cn("min-w-0 flex-1 text-sm font-medium text-card-foreground line-clamp-1", SEARCH_MATCH_MARK)}>
          <HighlightedSearchText text={title.text} allowMarks={title.formatted} />
        </div>
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground group-hover:bg-background">
          {resultLabel(hit)}
        </span>
      </div>
      {hasMeta && (
        <div className="mt-0.5 flex items-center gap-2 pl-5 text-xs text-muted-foreground">
          <PublicChatBadge hit={hit} />
          {isMessage && <SearchHitSpeakerChip hit={hit} className="group-hover:bg-background" />}
          {turnNo !== null && <span>Turn {turnNo}</span>}
          {agentName && <span>{agentName}</span>}
          {ts && (
            <span className="flex items-center gap-1">
              <Clock className="h-3 w-3" />
              {timeAgo(ts)}
            </span>
          )}
        </div>
      )}
      {body.text && (
        <div className={cn("mt-1 pl-5 text-xs text-muted-foreground line-clamp-2", SEARCH_MATCH_MARK)}>
          <HighlightedSearchText text={body.text} allowMarks={body.formatted} />
        </div>
      )}
    </button>
  );
}

/**
 * A further hit of the same chat, indented under its head the way a web
 * search shows a second page of one site. It leads with the matched text, not
 * the chat's title: that title is the head's, and repeating it on every row is
 * what made one chat's hits look like copies. `revealed` marks the first hit
 * an expansion brought in, which takes the focus the pressed button leaves.
 */
function SearchHitMoreRow({
  hit,
  onOpen,
  revealed = false,
}: {
  hit: SearchHit;
  onOpen: (hit: SearchHit) => void;
  revealed?: boolean;
}) {
  const body = hitBody(hit);
  const ts = hit.entry_ts ?? hit.updated_at ?? hit.created_at ?? hit.message_created_at;
  const turnNo = displayTurnNo(hit);
  const canNavigate = hitRoute(hit) !== null;
  return (
    <button
      onClick={() => onOpen(hit)}
      disabled={!canNavigate}
      data-search-hit-revealed={revealed ? "" : undefined}
      className={RESULT_ROW_CLASS}
    >
      {body.text ? (
        <div className={cn("text-xs text-foreground line-clamp-2", SEARCH_MATCH_MARK)}>
          <HighlightedSearchText text={body.text} allowMarks={body.formatted} />
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">{HIT_TYPE_META[hit.type]?.label ?? "Result"}</div>
      )}
      <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
        {hit.type === "session_message" && <SearchHitSpeakerChip hit={hit} className="group-hover:bg-background" />}
        {turnNo !== null && <span>Turn {turnNo}</span>}
        {ts && (
          <span className="flex items-center gap-1">
            <Clock className="h-3 w-3" />
            {timeAgo(ts)}
          </span>
        )}
      </div>
    </button>
  );
}

/**
 * "N more from this chat": the quiet button at the foot of a result's indented hits, in the house's compact ghost
 * size (h-8, 44px on a touch screen), its chevron on the hits' own left edge. It takes itself out when pressed, so
 * the focus is handed on first (the first hit it brings in) and a keyboard user is never dropped on the page.
 */
function SearchHitsMoreButton({ count, onExpand }: { count: number; onExpand: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={(event) => {
        const group = event.currentTarget.closest("[data-search-group]");
        flushSync(onExpand);
        group?.querySelector<HTMLElement>("[data-search-hit-revealed]")?.focus();
      }}
      className="-ml-2 h-8 gap-1.5 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground [&_svg]:size-3.5 [@media(pointer:coarse)]:min-h-11"
    >
      <ChevronDown aria-hidden />
      {count} more from this chat
    </Button>
  );
}

// ---------------------------------------------------------------------------
// Date Range Picker
// ---------------------------------------------------------------------------

function DateRangePicker({
  value,
  onChange,
}: {
  value: DateRange | undefined;
  onChange: (range: DateRange | undefined) => void;
}) {
  const [open, setOpen] = useState(false);

  const label = value?.from
    ? value.to
      ? `${format(value.from, "d MMM")} – ${format(value.to, "d MMM")}`
      : format(value.from, "d MMM yyyy")
    : null;

  return (
    <div className="flex items-center gap-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-full transition-colors ${
              value?.from
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            <CalendarDays className="w-3 h-3" />
            {label ?? "Date"}
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="range"
            selected={value}
            onSelect={(range) => {
              onChange(range);
              if (range?.to) setOpen(false);
            }}
            numberOfMonths={2}
            disabled={{ after: new Date() }}
          />
          {value?.from && (
            <div className="border-t border-border px-3 py-2 flex justify-end">
              <button
                onClick={() => { onChange(undefined); setOpen(false); }}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                Clear dates
              </button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      {value?.from && (
        <button
          onClick={() => onChange(undefined)}
          className="p-0.5 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Session metadata lookup -- enrich and filter full-text chat results
// ---------------------------------------------------------------------------

type SessionSearchMetadata = SessionFilterMetadata & { title?: string };
type SessionMetadataSnapshot = {
  keys: string;
  byKey: Map<string, SessionSearchMetadata>;
};

const EMPTY_SESSION_METADATA = new Map<string, SessionSearchMetadata>();

function useSessionMetadata(sessionKeys: string[]): {
  byKey: Map<string, SessionSearchMetadata>;
  loading: boolean;
} {
  const gw = useContext(GatewayContext);
  const keysStr = sessionKeys.join(",");
  const [snapshot, setSnapshot] = useState<SessionMetadataSnapshot>({
    keys: "",
    byKey: EMPTY_SESSION_METADATA,
  });

  useEffect(() => {
    if (!keysStr || gw.status !== "connected") {
      setSnapshot({ keys: keysStr, byKey: EMPTY_SESSION_METADATA });
      return;
    }

    let cancelled = false;
    const keys = keysStr.split(",");
    Promise.all(
      keys.map((key) =>
        gw
          .request("session_index.get", { sessionKey: key })
          .then((res) => {
            if (!res.ok || !res.payload) return null;
            const row = (res.payload as { session?: SessionIndexRow }).session;
            if (!row) return null;
            const title = row.pinLabel || row.title;
            return [key, {
              title: title || undefined,
              unread: !!row.unread || Number(row.unreadAgentCount ?? 0) > 0,
              isPinned: !!row.isPinned,
            }] as const;
          })
          .catch(() => null),
      ),
    ).then((results) => {
      if (cancelled) return;
      const map = new Map<string, SessionSearchMetadata>();
      for (const r of results) {
        if (r) map.set(r[0], r[1]);
      }
      setSnapshot({ keys: keysStr, byKey: map });
    });

    return () => { cancelled = true; };
  }, [gw, keysStr]);

  const ready = snapshot.keys === keysStr;
  return {
    byKey: ready ? snapshot.byKey : EMPTY_SESSION_METADATA,
    loading: keysStr.length > 0 && !ready,
  };
}

function ChatFilterButtons({
  pinnedOnly,
  unreadOnly,
  onPinnedChange,
  onUnreadChange,
}: {
  pinnedOnly: boolean;
  unreadOnly: boolean;
  onPinnedChange: (value: boolean) => void;
  onUnreadChange: (value: boolean) => void;
}) {
  const buttonClass = (active: boolean) =>
    `flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-full transition-colors ${
      active
        ? "bg-primary text-primary-foreground"
        : "bg-muted text-muted-foreground hover:text-foreground"
    }`;
  return (
    <>
      <button
        type="button"
        aria-pressed={pinnedOnly}
        onClick={() => onPinnedChange(!pinnedOnly)}
        className={buttonClass(pinnedOnly)}
      >
        <Pin className={`w-3 h-3 ${pinnedOnly ? "fill-current" : ""}`} />
        Pinned
      </button>
      <button
        type="button"
        aria-pressed={unreadOnly}
        onClick={() => onUnreadChange(!unreadOnly)}
        className={buttonClass(unreadOnly)}
      >
        <MessageSquare className={`w-3 h-3 ${unreadOnly ? "fill-current" : ""}`} />
        Unread
      </button>
    </>
  );
}

// ---------------------------------------------------------------------------
// Search page
// ---------------------------------------------------------------------------

const SEARCH_ASSIST_DEF = defineAssist({
  id: "search",
  title: "Search",
  coverage: {
    level: "info",
    notes:
      "This is the operator's manual search; the assistant searches the same content with the " +
      "context_search tool.",
  },
  summary:
    "The Search page: one search across the operator's chats, jobs, agents and files, with tabs (All, Chats, " +
    "Jobs, Files) to narrow it. On All, a chat that matches several times is one result with its first two " +
    "hits and a \"more from this chat\" button. Every tab says \"No results\" when nothing matches, and shows " +
    "\"Searching...\" in place of the last results only when a search takes over 300 ms. " +
    "The manual version of what the assistant does with its search tool.",
  context:
    "When the operator wants to find something, run the `context_search` tool and answer, rather than " +
    "pointing them at this page -- it reads the same content. The page is here for them to browse " +
    "results themselves.",
  panel: {
    title: "Search",
    placeholder: "Search your chats, agents, files…",
  },
});

export default function SearchPage() {
  useAssistDefinition(SEARCH_ASSIST_DEF, "page");
  const { ready } = useProject();
  return (
    // One page wash behind the input row and the results: each page-backdrop anchors its gradients to its own box,
    // so a row and a PageShell each wearing one met in a visible seam under the input (index.css, .search-page).
    <div className="search-page page-backdrop flex h-full flex-col bg-background">
      {/* The page's own input (private-repo/1p/plans/ui-shell/, B6), at every width. It
          sits above the result branches rather than inside them, so the
          first keystroke (which swaps the browse view for the results) and
          the project scope arriving never remount it and drop the caret. It
          does not scroll: the results scroll in their own shell below. The
          gutter keeps its right end clear of the bell from 640px up, as the
          page shell's rows are, and the measure matches the scope strip. */}
      <div className="shrink-0 px-[var(--page-gutter)] pt-4">
        <SearchQueryInput className="mx-auto max-w-3xl" />
      </div>
      <div className="relative min-h-0 flex-1">
        {ready ? <ResolvedSearchPage /> : (
          <PageShell>
            <div role="status" className="py-16 text-center text-sm text-muted-foreground">
              Loading project scope...
            </div>
          </PageShell>
        )}
      </div>
    </div>
  );
}

function ResolvedSearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const {
    enabled: projectsEnabled,
    allProjects,
    setAllProjects,
    selectedProject,
    scopeProjectId: scopedProjectId,
  } = useProject();
  // One answer for every source on this page: the selected Project, unless the
  // global project menu is on All projects or Projects are off.
  const queryRaw = searchParams.get("q") ?? "";
  const q = queryRaw.trim();
  const scope = (searchParams.get("scope") || "all") as SearchScope;
  const agentFilter = searchParams.get("agent") ?? "";
  const isSearching = q.length > 0;

  // Date range state (kept in component state, not URL, to avoid URL clutter)
  const [dateRange, setDateRange] = useState<DateRange | undefined>();

  const isChatScope = scope === "sessions";

  const handleHitClick = useCallback((hit: SearchHit) => {
    const route = hitRoute(hit);
    if (!route) return;
    if (hit.type === "session" || hit.type === "session_message" || hit.type === "compaction_report") {
      const sessionKey = hit.session_key ?? hit.source_id;
      void continueSession(sessionKey);
      navigate(route);
    } else {
      navigate(route);
    }
  }, [continueSession, navigate]);

  // Recent data for placeholder state
  // The placeholder's agent list and count follow the same scope as the results
  // below them, so the page does not answer two different questions at once.
  const roster = useAgentList();
  const scopedAgents = useProjectScopedAgents(roster);
  const agents = !projectsEnabled || allProjects ? roster : scopedAgents;
  const { jobs } = useJobList({ limit: 50, projectId: scopedProjectId });
  const { messages } = useOperatorInbox({ limit: 20, includeRead: true, onlyInputNeeded: false, toOperatorOnly: false, poll: false });

  // No implicit agent. Chats mode used to fall back to the default agent when
  // the URL named none, so an operator looking at a box that said "All agents"
  // was in fact reading main's chats only, and a customer-facing bot's
  // conversations were missing with nothing on screen to explain it (#436).
  // The Project does the scoping; the agent narrows it only when asked.
  const effectiveAgentFilter = isChatScope ? agentFilter : "";

  // Chat filters are URL-driven so sidebar/deep links can open the same view.
  const pinnedOnly = searchParams.get("pinned") === "1";
  const unreadOnly = searchParams.get("unread") === "1";
  const setChatFilter = useCallback((name: "pinned" | "unread", value: boolean) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value) next.set(name, "1"); else next.delete(name);
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const setPinnedOnly = useCallback((value: boolean) => {
    setChatFilter("pinned", value);
  }, [setChatFilter]);
  const setUnreadOnly = useCallback((value: boolean) => {
    setChatFilter("unread", value);
  }, [setChatFilter]);

  // Infinite sessions for chat scope placeholder
  // The browse list answers the same question as the search below it. It used
  // to send no Project at all, which only looked right while an implicit main
  // filter was hiding the rest of the instance.
  const infiniteSessions = useInfiniteSessions({
    agentId: effectiveAgentFilter || undefined,
    isPinned: pinnedOnly ? true : undefined,
    unread: unreadOnly ? true : undefined,
    projectId: scopedProjectId,
  });

  // For chat scope, fetch sessions plus entry-anchored messages and reports.
  const chatSerpMode = isChatScope && isSearching;
  const meiliType = chatSerpMode
    ? undefined // fetch all types, we'll filter client-side
    : scope !== "all" ? SEARCH_SCOPES[scope]?.meiliType : undefined;
  const dateFilter = buildDateFilter(dateRange);
  const agentFilterStr = effectiveAgentFilter && isChatScope ? `agent_id = "${effectiveAgentFilter}"` : undefined;
  // Combine filters
  const chatTypeFilter = chatSerpMode
    ? `type = "session" OR type = "session_message" OR type = "compaction_report"`
    : undefined;
  const combinedFilters = [chatTypeFilter, agentFilterStr, dateFilter].filter(Boolean);
  const meiliFilter = combinedFilters.length > 0
    ? combinedFilters.map((f) => `(${f})`).join(" AND ")
    : undefined;

  // Stable sort reference -- avoid recreating array every render (breaks useEffect deps)
  const searchSort = useMemo(
    () => (dateRange?.from ? ["updated_at_ts:desc"] : undefined),
    [dateRange?.from],
  );

  const { results: searchResults, answeredQuery, loading: searchLoading, error: searchError } = useSearch({
    query: q,
    type: meiliType,
    filter: meiliFilter,
    sort: searchSort,
    limit: chatSerpMode ? 80 : 40,
    projectId: scopedProjectId,
    // The query arrives already settled (useSearchQuery waits for typing to
    // pause), so a second wait here would only add to it.
    debounceMs: 0,
  });

  // SERP grouping for chat scope
  const chatSerp = useMemo(() => {
    if (!chatSerpMode || !searchResults) return [];
    return buildChatSerp(searchResults.hits);
  }, [chatSerpMode, searchResults]);

  // Enrich chat SERP results with session-index metadata. The title lookup was
  // already required; unread/pinned filtering rides the same point requests.
  const sessionKeys = useMemo(
    () => chatSerp.map((r) => r.sessionKey),
    [chatSerp],
  );
  const { byKey: sessionMetadata, loading: sessionMetadataLoading } = useSessionMetadata(sessionKeys);
  const hasSessionFilter = pinnedOnly || unreadOnly;
  const filteredChatSerp = useMemo(() => {
    if (!hasSessionFilter) return chatSerp;
    if (sessionMetadataLoading) return [];
    return chatSerp.filter((result) => matchesSessionFilters(
      sessionMetadata.get(result.sessionKey),
      { pinnedOnly, unreadOnly },
    ));
  }, [chatSerp, hasSessionFilter, pinnedOnly, unreadOnly, sessionMetadata, sessionMetadataLoading]);
  const chatFilterLoading = chatSerpMode && hasSessionFilter && sessionMetadataLoading;
  const chatResultsLoading = searchLoading || chatFilterLoading;
  const filteredChatLabel = [unreadOnly ? "unread" : "", pinnedOnly ? "pinned" : "", "chats"]
    .filter(Boolean)
    .join(" ");

  // Two ways a zero-result chat search is narrower than the operator meant:
  // scoped to one project, or (via a deep link) to one agent. Offer a way
  // out of each rather than just saying "try adjusting the filters".
  const canWidenToAllProjects = projectsEnabled && !allProjects;
  const filteredAgentName = agentFilter ? (agents.find((a) => a.id === agentFilter)?.name ?? agentFilter) : "";
  const canWidenToAllAgents = isChatScope && Boolean(agentFilter);

  // Split search hits by type (non-chat scopes)
  const agentHits = useMemo(() =>
    searchResults?.hits.filter((h) => h.type === "agent") ?? [],
    [searchResults],
  );
  const otherHits = useMemo<SearchHit[]>(() =>
    searchResults?.hits.filter((h) => h.type !== "agent") ?? [],
    [searchResults],
  );
  const hitGroups = useMemo(() => groupSearchHits(otherHits), [otherHits]);
  // Which results show all their chat's hits, for this query only: a new
  // search starts folded again.
  const [expandedGroups, setExpandedGroups] = useState<{ query: string; keys: ReadonlySet<string> }>(
    { query: "", keys: new Set() },
  );
  const expandedGroupKeys = expandedGroups.query === q ? expandedGroups.keys : EMPTY_GROUP_KEYS;
  const expandGroup = useCallback(
    (key: string) => setExpandedGroups({ query: q, keys: new Set([...expandedGroupKeys, key]) }),
    [q, expandedGroupKeys],
  );

  // Placeholder scope visibility
  const showAgents = scope === "all" || scope === "agents";
  const showJobs = scope === "all" || scope === "jobs";
  const showMessages = scope === "all";
  const showSessions = scope === "all";

  // Recent sessions via runtime RPC (with titles)
  const { sessions: allSessions, loading: sessionsLoading } = useRecentSessions(agents, agents[0]?.id ?? "", true, scopedProjectId);

  // Placeholder slices
  const recentAgents = useMemo(() => showAgents ? agents.slice(0, 4) : [], [agents, showAgents]);
  const recentJobs = useMemo(() => showJobs ? jobs.slice(0, 5) : [], [jobs, showJobs]);
  const recentMessages = useMemo(() => showMessages ? messages.slice(0, 5) : [], [messages, showMessages]);
  const recentSessions = useMemo(() => {
    if (!showSessions) return [];
    const filtered = agentFilter ? allSessions.filter((s) => s.agentId === agentFilter) : allSessions;
    return filtered.slice(0, 5);
  }, [allSessions, showSessions, agentFilter]);

  // Stats
  const activeJobs = jobs.filter((j) => j.status === "active").length;
  const unreadMessages = messages.filter((m) => !m.readBy.includes("operator")).length;

  // What the results area says, the same on every tab (Frank, 2026-11-16). The last hits stay while a new query runs,
  // and an answer within LOADER_DELAY_MS replaces them straight away. Past it the search is slow: the old hits go and
  // "Searching..." with the skeleton takes their place until the answer comes. Once the index has answered with none,
  // the area says "No results" for that query (`answeredQuery`, the query the hits answer, not the one in the box),
  // and a failure stands alone.
  const chatSlow = useDelayedTrue(chatResultsLoading, LOADER_DELAY_MS);
  const otherSlow = useDelayedTrue(searchLoading, LOADER_DELAY_MS);
  const chatRowsShown = filteredChatSerp.length > 0;
  const otherRowsShown = agentHits.length > 0 || otherHits.length > 0;
  const noResultsFor = answeredQuery ?? q;
  const chatNoResults = !searchError && searchResults !== null && !chatFilterLoading && !chatRowsShown;
  const otherNoResults = !searchError && searchResults !== null && !otherRowsShown;
  const noResultsDetail = (
    <>
      {chatSerpMode && hasSessionFilter ? `No ${filteredChatLabel} match. Try a different search term or turn a filter off.` : "Try a different search term."}
      {canWidenToAllProjects && <> Only the &ldquo;{selectedProject?.name ?? "current"}&rdquo; project is searched right now.</>}
      {canWidenToAllAgents && <> Only {filteredAgentName}&rsquo;s chats are shown right now.</>}
    </>
  );
  const noResultsAction = (canWidenToAllProjects || canWidenToAllAgents) && (
    <>
      {canWidenToAllProjects && (
        <Button size="sm" variant="outline" onClick={() => setAllProjects(true)}>
          Search all projects
        </Button>
      )}
      {canWidenToAllAgents && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const next = new URLSearchParams(searchParams);
            next.delete("agent");
            setSearchParams(next);
          }}
        >
          Show all agents
        </Button>
      )}
    </>
  );

  // -------------------------------------------------------------------------
  // Render: active search -- SERP style for chat scope
  // -------------------------------------------------------------------------

  if (isSearching && chatSerpMode) {
    return (
      <PageShell>
        <div className="space-y-4">
          {/* Date range and chat filters */}
          <div className="flex flex-wrap items-center gap-3">
            <DateRangePicker value={dateRange} onChange={setDateRange} />
            <SearchingStatus shown={chatSlow} />
            <div className="ml-auto flex items-center gap-2">
              <ChatFilterButtons
                pinnedOnly={pinnedOnly}
                unreadOnly={unreadOnly}
                onPinnedChange={setPinnedOnly}
                onUnreadChange={setUnreadOnly}
              />
              {searchResults && !chatResultsLoading && (
                <span className="text-xs text-muted-foreground">{searchResults.processingTimeMs}ms</span>
              )}
            </div>
          </div>

          <SearchResultsSkeleton shown={chatSlow} />

          {!chatResultsLoading && searchError && <SearchError message={searchError} />}

          {chatNoResults && !chatSlow && (
            <SearchNoResults query={noResultsFor} detail={noResultsDetail} action={noResultsAction} />
          )}

          {/* Flat rows with a hairline between them, not a card. A panel around
              a list of results framed them as one object; the results ARE the
              page here, so a container round them was a container inside a
              container. */}
          {chatRowsShown && !chatSlow && (
            <div className="divide-y divide-border" aria-busy={chatResultsLoading}>
              {filteredChatSerp.map((result) => {
                const sessionHit = result.session;
                const firstHit = sessionHit
                  ?? result.messages.find((hit) => entryLocatorFromHit(hit) !== null)
                  ?? result.messages[0];
                if (!firstHit) return null;

                const mainRoute = hitRoute(firstHit);
                const indexTitle = sessionMetadata.get(result.sessionKey)?.title;
                const title: SearchDisplayText = indexTitle?.trim()
                  ? { text: chatTitleOrDefault(indexTitle), formatted: false }
                  : (sessionHit ? hitTitle(sessionHit) : cleanSessionTitle(firstHit));
                const agentName = hitAgentName(firstHit);
                const ts = firstHit.entry_ts ?? firstHit.updated_at ?? firstHit.created_at ?? firstHit.message_created_at;
                const sessionBody: SearchDisplayText = sessionHit ? hitBody(sessionHit) : { text: "", formatted: false };

                return (
                  <div key={result.sessionKey} className="py-4">
                    <button
                      onClick={() => handleHitClick(firstHit)}
                      disabled={!mainRoute}
                      className="w-full text-left transition-opacity enabled:hover:opacity-80 disabled:cursor-default"
                    >
                      {/* Title first: it is what the reader is scanning for.
                          Who and when answer the follow-up question, so they
                          sit under it rather than above, where they pushed the
                          thing being looked for down a line. */}
                      <div className="flex items-start gap-1.5">
                        <MessageSquare className="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <div className={cn("min-w-0 flex-1 text-base font-medium text-foreground hover:underline line-clamp-1", SEARCH_MATCH_MARK)}>
                          <HighlightedSearchText text={title.text} allowMarks={title.formatted} />
                        </div>
                      </div>
                      {(agentName || ts || firstHit.public_chat) && (
                        <div className="mt-0.5 flex items-center gap-1.5 pl-5 text-xs text-muted-foreground">
                          <PublicChatBadge hit={firstHit} />
                          {agentName && <span>{agentName}</span>}
                          {agentName && ts && <span>&middot;</span>}
                          {ts && <span>{timeAgo(ts)}</span>}
                        </div>
                      )}
                      {/* Body snippet */}
                      {sessionBody.text && (
                        <div className={cn("mt-1 pl-5 text-sm text-muted-foreground line-clamp-2", SEARCH_MATCH_MARK)}>
                          <HighlightedSearchText text={sessionBody.text} allowMarks={sessionBody.formatted} />
                        </div>
                      )}
                    </button>

                    {/* Sub-results: matching messages (max 3) */}
                    {result.messages.length > 0 && (
                      <div className="mt-2 ml-5 space-y-1.5 border-l-2 border-border/60 pl-3.5">
                        {result.messages.slice(0, 3).map((msg) => {
                          const formattedMsgBody = msg._formatted?.body;
                          const rawBody = formattedMsgBody ?? msg.body ?? "";
                          const allowMsgMarks = Boolean(formattedMsgBody);
                          const msgBody = formatSearchSnippet(withoutProgressNotes(msg, rawBody), 280, allowMsgMarks);
                          const msgTs = msg.entry_ts ?? msg.message_created_at ?? msg.updated_at;
                          const turnNo = displayTurnNo(msg);
                          const canNavigate = hitRoute(msg) !== null;
                          return (
                            <button
                              key={msg.id}
                              onClick={() => handleHitClick(msg)}
                              disabled={!canNavigate}
                              className="w-full text-left py-1 flex items-start gap-2 enabled:hover:bg-accent/30 transition-colors rounded px-1.5 -mx-1.5 disabled:cursor-default"
                            >
                              <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/40 mt-0.5 shrink-0" />
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5">
                                  {/* Who said it: operator, agent, visitor or external sender (A3). */}
                                  <SearchHitSpeakerChip hit={msg} className="text-[11px]" />
                                  {msg.type === "compaction_report" && !msg.speaker && (
                                    <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0">
                                      Summary
                                    </span>
                                  )}
                                  {turnNo !== null && (
                                    <span className="text-[11px] text-muted-foreground/50">Turn {turnNo}</span>
                                  )}
                                  {msgTs && (
                                    <span className="text-[11px] text-muted-foreground/50">{timeAgo(msgTs)}</span>
                                  )}
                                </div>
                                {msgBody && (
                                  <div className={cn("text-[13px] text-muted-foreground line-clamp-2 mt-0.5", SEARCH_MATCH_MARK)}>
                                    <HighlightedSearchText text={msgBody} allowMarks={Boolean(formattedMsgBody)} />
                                  </div>
                                )}
                              </div>
                            </button>
                          );
                        })}
                        {result.messages.length > 3 && (
                          <button
                            onClick={() => handleHitClick(firstHit)}
                            disabled={!mainRoute}
                            className="text-xs text-foreground enabled:hover:underline py-1 pl-5 disabled:cursor-default disabled:text-muted-foreground"
                          >
                            +{result.messages.length - 3} more messages
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </PageShell>
    );
  }

  // -------------------------------------------------------------------------
  // Render: active search results (non-chat scopes)
  // -------------------------------------------------------------------------

  if (isSearching) {
    return (
      <PageShell>
        <div className="space-y-6">
          {/* Date filter for non-chat scopes */}
          <div className="flex items-center gap-3">
            <DateRangePicker value={dateRange} onChange={setDateRange} />
            <SearchingStatus shown={otherSlow} />
          </div>

          {/* Agent hits -- horizontal cards */}
          {agentHits.length > 0 && !otherSlow && (
            <section aria-busy={searchLoading}>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                  <Bot className="w-3 h-3 text-muted-foreground" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Agents</h2>
                <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">{agentHits.length}</span>
              </div>
              <div className="flex gap-3 overflow-x-auto pb-1">
                {agentHits.map((hit, i) => {
                  const name = hit.title || hit.source_id;
                  const c = AGENT_COLOURS[i % AGENT_COLOURS.length];
                  return (
                    <button
                      key={hit.id}
                      onClick={() => handleHitClick(hit)}
                      className={`bg-card rounded-xl border border-border border-t-2 ${c.border} p-4 text-left hover:bg-accent transition-colors min-w-[140px] shrink-0`}
                    >
                      <div className={`w-10 h-10 rounded-full ${c.bg} ${c.text} flex items-center justify-center text-sm font-bold mb-2`}>
                        {name[0]?.toUpperCase()}
                      </div>
                      <div className="text-sm font-medium text-card-foreground truncate">{name}</div>
                      <div className="text-xs text-muted-foreground truncate">{hit.body?.split("\n")[0] ?? ""}</div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <SearchResultsSkeleton shown={otherSlow} />

          {!searchLoading && searchError && <SearchError message={searchError} />}

          {otherNoResults && !otherSlow && (
            <SearchNoResults query={noResultsFor} detail={noResultsDetail} action={noResultsAction} />
          )}

          {/* Mixed results list */}
          {otherHits.length > 0 && !otherSlow && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                  <Search className="w-3 h-3 text-muted-foreground" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Results</h2>
                <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">
                  {hitGroups.length}
                </span>
                {searchResults && (
                  <span className="text-xs text-muted-foreground ml-auto">{searchResults.processingTimeMs}ms</span>
                )}
              </div>
              <div className="divide-y divide-border" aria-busy={searchLoading}>
                {hitGroups.map((group) => {
                  const expanded = expandedGroupKeys.has(group.key);
                  const shown = expanded ? group.hits : group.hits.slice(0, SEARCH_GROUP_VISIBLE_HITS);
                  const [head, ...more] = shown;
                  const hiddenCount = group.hits.length - shown.length;
                  return (
                    <div key={group.key} data-search-group className="py-4">
                      <SearchHitRow hit={head} onOpen={handleHitClick} />
                      {(more.length > 0 || hiddenCount > 0) && (
                        <div className="ml-5 mt-0.5 border-l border-border pl-3">
                          {more.map((hit, index) => (
                            <SearchHitMoreRow
                              key={hit.id}
                              hit={hit}
                              onOpen={handleHitClick}
                              revealed={expanded && index === SEARCH_GROUP_VISIBLE_HITS - 1}
                            />
                          ))}
                          {hiddenCount > 0 && (
                            <SearchHitsMoreButton count={hiddenCount} onExpand={() => expandGroup(group.key)} />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </PageShell>
    );
  }

  // -------------------------------------------------------------------------
  // Render: chat scope placeholder -- virtualized chat history
  // -------------------------------------------------------------------------

  if (isChatScope) {
    return (
      <ChatHistoryList
        pinnedOnly={pinnedOnly}
        onPinnedChange={setPinnedOnly}
        unreadOnly={unreadOnly}
        onUnreadChange={setUnreadOnly}
        infiniteSessions={infiniteSessions}
        onOpenSession={(key) => {
          void continueSession(key);
          navigate(chatRoute(key));
        }}
      />
    );
  }

  // -------------------------------------------------------------------------
  // Render: placeholder (no search query)
  // -------------------------------------------------------------------------

  return (
    <PageShell>
      <div className="space-y-6">
        {/* Summary stat cards */}
        <div className="grid grid-cols-3 gap-3">
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-muted flex items-center justify-center">
              <Users className="w-4 h-4 text-muted-foreground" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{agents.length}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Agents</div>
            </div>
          </div>
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-muted flex items-center justify-center">
              <Zap className="w-4 h-4 text-muted-foreground" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{activeJobs}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Active Jobs</div>
            </div>
          </div>
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-muted flex items-center justify-center">
              <MessageSquare className="w-4 h-4 text-muted-foreground" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{unreadMessages}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Unread</div>
            </div>
          </div>
        </div>

        {/* Agents -- limited to 4 */}
        {recentAgents.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-3">
              <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                <Bot className="w-3 h-3 text-muted-foreground" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">Agents</h2>
              <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">{agents.length}</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {recentAgents.map((agent, i) => {
                const name = agent.name ?? agent.id;
                const c = AGENT_COLOURS[i % AGENT_COLOURS.length];
                return (
                  <button
                    key={agent.id}
                    onClick={() => navigate(`/agents/${agent.id}`)}
                    className={`bg-card rounded-xl border border-border border-t-2 ${c.border} p-4 text-left hover:bg-accent transition-colors`}
                  >
                    <div className={`w-10 h-10 rounded-full ${c.bg} ${c.text} flex items-center justify-center text-sm font-bold mb-2`}>
                      {name[0]?.toUpperCase()}
                    </div>
                    <div className="text-sm font-medium text-card-foreground truncate">{name}</div>
                    <div className="text-xs text-muted-foreground truncate">{agent.model ?? agent.id}</div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Two columns: Recent Jobs + Recent Messages */}
        {(recentJobs.length > 0 || recentMessages.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Recent Jobs */}
          {recentJobs.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                  <Briefcase className="w-3 h-3 text-muted-foreground" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Recent Jobs</h2>
              </div>
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {recentJobs.map((job) => (
                  <button
                    key={job.id}
                    onClick={() => navigate(`/jobs/${job.id}`)}
                    className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                  >
                    <div className={`w-2 h-2 rounded-full shrink-0 ${
                      job.status === "active" ? "bg-info" : job.status === "completed" ? "bg-success" : job.status === "cancelled" ? "bg-destructive" : "bg-muted-foreground/30"
                    }`} />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-card-foreground truncate">{job.title}</div>
                      {job.shortDescription && (
                        <div className="text-xs text-muted-foreground truncate">{job.shortDescription}</div>
                      )}
                    </div>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                      job.status === "active"
                        ? "bg-info/10 text-info"
                        : job.status === "completed"
                        ? "bg-success/10 text-success"
                        : job.status === "cancelled"
                        ? "bg-destructive/10 text-destructive"
                        : "bg-muted text-muted-foreground"
                    }`}>
                      {job.status}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Recent Messages */}
          {recentMessages.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                  <MessageSquare className="w-3 h-3 text-muted-foreground" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Recent Messages</h2>
              </div>
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {recentMessages.map((msg) => {
                  const agentName = msg.fromAgentId.split(":").at(-1) ?? "?";
                  const avatarColor = MSG_COLOURS[hashStr(msg.fromAgentId) % MSG_COLOURS.length];
                  const isUnread = !msg.readBy.includes("operator");
                  return (
                    <button
                      key={msg.id}
                      onClick={() => navigate(`/jobs/${msg.jobId}`)}
                      className={`w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors ${isUnread ? "bg-accent/40" : ""}`}
                    >
                      <div className={`w-7 h-7 rounded-full ${avatarColor} flex items-center justify-center text-[11px] font-bold shrink-0`}>
                        {agentName[0]?.toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm text-card-foreground truncate">{msg.subject ?? msg.bodyPreview}</span>
                          {isUnread && <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {agentName} &middot; {timeAgo(msg.sentAt)}
                        </div>
                      </div>
                      {msg.inputNeeded && isUnread && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-warning/15 text-warning shrink-0">
                          needs input
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
        )}

        {/* Recent Chats */}
        {(recentSessions.length > 0 || (sessionsLoading && showSessions)) && (
          <section>
            <div className="flex items-center gap-2 mb-3">
              <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                <MessageSquare className="w-3 h-3 text-muted-foreground" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">Recent Chats</h2>
            </div>
            {sessionsLoading ? (
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3">
                    <Skeleton className="w-7 h-7 rounded-lg shrink-0" />
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <Skeleton className="h-3.5 w-3/4" />
                      <Skeleton className="h-3 w-1/3" />
                    </div>
                    <Skeleton className="h-3 w-10 shrink-0" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {recentSessions.map((s) => {
                  const title = sessionTitle(s);
                  const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
                  const sessionKey = s.key;
                  return (
                    <button
                      key={sessionKey}
                      onClick={() => { void continueSession(sessionKey); navigate(chatRoute(sessionKey)); }}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                    >
                      <div className="w-7 h-7 rounded-lg bg-muted flex items-center justify-center shrink-0">
                        <MessageSquare className="w-3.5 h-3.5 text-muted-foreground" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-card-foreground truncate">{title}</div>
                        {s.agentId && (
                          <div className="text-xs text-muted-foreground">{s.agentId.split(":").at(-1)}</div>
                        )}
                      </div>
                      {age && (
                        <span className="text-[11px] text-muted-foreground shrink-0">{age}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Date grouping helpers
// ---------------------------------------------------------------------------

type FlatItem =
  | { type: "header"; label: string }
  | { type: "session"; session: TaggedSessionRow };

function dateGroupLabel(ts: number): string {
  const d = new Date(ts);
  if (isToday(d)) return "Today";
  if (isYesterday(d)) return "Yesterday";
  if (isThisWeek(d, { weekStartsOn: 1 })) return format(d, "EEEE");
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return format(d, "d MMM");
  return format(d, "d MMM yyyy");
}

function buildFlatList(sessions: TaggedSessionRow[]): FlatItem[] {
  const items: FlatItem[] = [];
  let lastGroup = "";
  for (const s of sessions) {
    const group = s.updatedAt ? dateGroupLabel(s.updatedAt) : "Unknown";
    if (group !== lastGroup) {
      items.push({ type: "header", label: group });
      lastGroup = group;
    }
    items.push({ type: "session", session: s });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Virtualized chat history list (sessions scope only)
// ---------------------------------------------------------------------------

function ChatHistoryList({
  pinnedOnly,
  onPinnedChange,
  unreadOnly,
  onUnreadChange,
  infiniteSessions,
  onOpenSession,
}: {
  pinnedOnly: boolean;
  onPinnedChange: (v: boolean) => void;
  unreadOnly: boolean;
  onUnreadChange: (v: boolean) => void;
  infiniteSessions: ReturnType<typeof useInfiniteSessions>;
  onOpenSession: (key: string) => void;
}) {
  const { sessions, totalCount, loading, loadingMore, hasMore, loadMore } = infiniteSessions;
  const showSkeleton = useDelayedTrue(loading, LOADER_DELAY_MS);

  const flatItems = useMemo(() => buildFlatList(sessions), [sessions]);

  const scrollRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: flatItems.length + (hasMore ? 1 : 0),
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      if (index >= flatItems.length) return 48;
      const item = flatItems[index];
      return item.type === "header" ? 36 : 56;
    },
    overscan: 10,
  });

  // Load more when sentinel approaches
  const lastItem = virtualizer.getVirtualItems().at(-1);
  useEffect(() => {
    if (!lastItem || !hasMore || loadingMore) return;
    if (lastItem.index >= flatItems.length - 5) {
      loadMore();
    }
  }, [lastItem, flatItems.length, hasMore, loadingMore, loadMore]);

  if (loading) {
    // Switching agent clears the list and reloads, which is usually quick, so
    // the skeleton waits the same 400ms the search skeletons do rather than
    // shimmering for one frame on every change. The header still renders while
    // it waits: falling through would hit the "No chats yet" branch below,
    // which would flash a wrong answer instead of a premature skeleton.
    return (
      <PageShell padding="p-0">
        <div className="max-w-3xl mx-auto px-6 pt-4 pb-2">
          <div className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Chats</div>
        </div>
        {showSkeleton && (
          <div className="max-w-3xl mx-auto divide-y divide-border">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-6 py-3">
                <div className="flex-1 min-w-0 space-y-1.5">
                  <Skeleton className="h-3.5 w-3/5" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
                <Skeleton className="h-3 w-10 shrink-0" />
              </div>
            ))}
          </div>
        )}
      </PageShell>
    );
  }

  if (sessions.length === 0 && !pinnedOnly && !unreadOnly) {
    return (
      <PageShell>
        <div className="text-center py-16">
          <MessageSquare className="w-10 h-10 text-muted-foreground/20 mx-auto mb-3" />
          <p className="text-sm text-muted-foreground">No chats yet</p>
        </div>
      </PageShell>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="h-full overflow-auto"
      style={{ scrollbarGutter: "stable" }}
    >
      <div className="max-w-3xl mx-auto">
        {/* Header: count + session filters */}
        <div className="px-6 pt-4 pb-1 flex items-center gap-3">
          <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Chats</span>
          <span className="text-[11px] text-muted-foreground/50">{totalCount}</span>
          <div className="ml-auto flex items-center gap-2">
            <ChatFilterButtons
              pinnedOnly={pinnedOnly}
              unreadOnly={unreadOnly}
              onPinnedChange={onPinnedChange}
              onUnreadChange={onUnreadChange}
            />
          </div>
        </div>

        {/* Empty state for active session filters */}
        {sessions.length === 0 && (pinnedOnly || unreadOnly) && (
          <div className="text-center py-16">
            {pinnedOnly && !unreadOnly ? (
              <Pin className="w-8 h-8 text-muted-foreground/20 mx-auto mb-3" />
            ) : (
              <MessageSquare className="w-8 h-8 text-muted-foreground/20 mx-auto mb-3" />
            )}
            <p className="text-sm text-muted-foreground">
              {unreadOnly && pinnedOnly ? "No unread pinned chats" : unreadOnly ? "No unread chats" : "No pinned chats"}
            </p>
          </div>
        )}

        {/* Virtualised list */}
        {sessions.length > 0 && (
          <div
            style={{ height: virtualizer.getTotalSize(), position: "relative" }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              if (vItem.index >= flatItems.length) {
                return (
                  <div
                    key="sentinel"
                    ref={virtualizer.measureElement}
                    data-index={vItem.index}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="flex items-center justify-center py-3"
                  >
                    {loadingMore && (
                      <Loader2 className="w-4 h-4 text-muted-foreground animate-spin" />
                    )}
                  </div>
                );
              }

              const item = flatItems[vItem.index];

              if (item.type === "header") {
                return (
                  <div
                    key={`h-${item.label}`}
                    ref={virtualizer.measureElement}
                    data-index={vItem.index}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vItem.start}px)`,
                    }}
                    className="px-6 pt-4 pb-1"
                  >
                    <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                      {item.label}
                    </span>
                  </div>
                );
              }

              const s = item.session;
              const title = sessionTitle(s);
              const preview = chatPreviewText(s.lastMessagePreview, { cardAnswers: true }) || undefined;
              const flatPreview = preview
                ?.replace(/\n+/g, " ")
                .replace(/#{1,6}\s+/g, "")
                .replace(/^\s*[-*+]\s+/gm, "")
                .replace(/\s{2,}/g, " ")
                .trim();
              const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
              const agentName = s.agentId?.split(":").at(-1);

              return (
                <button
                  key={s.key}
                  ref={virtualizer.measureElement}
                  data-index={vItem.index}
                  type="button"
                  onClick={() => onOpenSession(s.key)}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vItem.start}px)`,
                  }}
                  className="w-full flex items-start gap-3 px-6 py-2.5 text-left hover:bg-accent/50 transition-colors border-b border-border/40"
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-2">
                      <span className="text-sm text-foreground truncate">{title}</span>
                      {agentName && (
                        <span className="text-[11px] text-muted-foreground/50 shrink-0">{agentName}</span>
                      )}
                    </div>
                    {flatPreview && (
                      <div className="text-[12px] text-muted-foreground/70 truncate mt-0.5">
                        {flatPreview}
                      </div>
                    )}
                  </div>
                  <span className="text-[11px] text-muted-foreground/50 tabular-nums shrink-0 pt-0.5">{age}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
