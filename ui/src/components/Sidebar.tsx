import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { Activity, Archive, ArrowDown, ArrowUp, BarChart3, Bell, Bot, Brain, Briefcase, Bug, Check, CheckSquare, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock, Contact, Cpu, FileKey2, FileText, FlaskConical, Folder, FolderInput, FolderOpen, GitFork, HardDrive, HelpCircle, Home, KeyRound, LayoutGrid, Loader2, LogOut, MessageCircle, MessageSquare, MonitorSmartphone, MoonStar, MoreHorizontal, PanelLeft, Pencil, Pin, PlugZap, Search, Server, Settings, Sparkles, SquarePen, Trash2, Users, Webhook, Workflow, Wrench, X, Phone, Zap } from "lucide-react";
import { useActiveFlowRunCount } from "@/hooks/useFlowRuns";
import { useActiveSessionKeys } from "@/hooks/useActiveSessionKeys";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useHelpUrl, openHelp } from "@/hooks/use-help-url";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAgentUsage, rankAgentsByUsage } from "@/hooks/useAgentUsage";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { useSidebarRailState } from "@/hooks/useSidebarRailState";
import { useChatTrashCount } from "@/hooks/useChatTrashCount";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import {
  agentPagePathForSelection,
  newChatPathForSelection,
  resolveSidebarAgentScope,
  sidebarAgentIdForPath,
} from "@/lib/sidebar-agent-scope";
import {
  canChatWithAgent,
  filterChatCapableAgents,
  filterSessionBrowsableAgents,
  isEngramSession,
} from "@/lib/agent-detail-policy";
import { BrandMark } from "@/components/BrandMark";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import {
  isSidebarSessionVisible,
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  isEngramTerminalSessionChange,
} from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { beginEarlyChatOpen } from "@/gateway/chatOpenCoordinator";
import { saveConfig, defaultConfig, loadConfig, getEasyAuthUrl, isDirectMode } from "@/gateway/settings";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import {
  chatTitleOrDefault,
  sessionTitle,
} from "@/components/session-helpers";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { FolderPickerPanel } from "@/components/sidebar/FolderPicker";
import {
  FolderTree,
  type FolderPageStatus,
  type FolderTreeHandle,
} from "@/components/sidebar/FolderTree";
import { SidebarChatDropZone } from "@/components/sidebar/SidebarChatDropZone";
import {
  aggregateFolderStats,
  moveKeysAroundTarget,
  nextPinnedDisplayMode,
  orderRowsByKeys,
  orderedFolderRows,
  useChatFolders,
  visibleFolderIds,
  type ChatFolderStats,
} from "@/hooks/useChatFolders";
import { useInlineRename } from "@/hooks/useInlineRename";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import {
  SidebarChatSelectionControls,
  type SidebarDeleteProgress,
  type SidebarSelectionBusyAction,
} from "@/components/sidebar/SidebarChatSelectionControls";
import { useProject } from "@/contexts/ProjectContext";
import { PROJECT_ROUTE } from "@/lib/project-routes";
import {
  listAllTrashedChats,
  moveChatToTrash,
  permanentlyDeleteChat,
  resolveChatTrashSelectionRoots,
  trashSubtreeRoots,
  type ChatTrashCandidate,
} from "@/lib/chat-trash";
import {
  nextSidebarChatSelection,
  retainAvailableSidebarChatSelection,
} from "@/lib/sidebar-chat-selection";
import {
  describeTrashFailures,
  errorMessage,
  showPersistentTrashError,
  type TrashOperationFailure,
} from "@/lib/trash-notifications";
import {
  afterNextPaint,
  beginSidebarChatNavigation,
  beginSidebarPageNavigation,
  finishSidebarNavigation,
  preserveSidebarComposerFocusFrame,
  pushSidebarChatHistoryEntry,
} from "@/lib/sidebar-navigation";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type NavItem = { to: string; label: string; icon: typeof MessageSquare };

// A chat-surface path shows a BLANK chat unless its /chat/* splat is a
// session: `agent/<id>/aa/<uuid>` -- >=3 segments starting "agent"
// (Index.tsx's disambiguation rule). Bare /chat and single-segment
// /chat/<agent-id> are still new chats.
function isNewChatPath(pathname: string): boolean {
  if (pathname === "/" || pathname === "/chat") return true;
  if (!pathname.startsWith("/chat/")) return false;
  const segments = pathname.slice("/chat/".length).split("/").filter(Boolean);
  return !(segments[0] === "agent" && segments.length >= 3);
}

function sessionKeyFromChatPath(pathname: string): string | null {
  if (!pathname.startsWith("/chat/")) return null;
  const segments = pathname.slice("/chat/".length).split("/").filter(Boolean);
  return segments[0] === "agent" && segments.length >= 3 ? segments.join(":") : null;
}

// Day label -- same logic as Activity page

function dateLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.floor((today.getTime() - msgDay.getTime()) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

type DayGroup = { label: string; sessions: TaggedSessionRow[] };

function groupByDay(sessions: TaggedSessionRow[]): DayGroup[] {
  const groups: DayGroup[] = [];
  let current: DayGroup | null = null;
  for (const s of sessions) {
    const label = s.updatedAt ? dateLabel(s.updatedAt) : "Older";
    if (!current || current.label !== label) {
      current = { label, sessions: [] };
      groups.push(current);
    }
    current.sessions.push(s);
  }
  return groups;
}
// Sidebar sessions fetch via session index

const SIDEBAR_SESSIONS_LIMIT = 100;
const PINNED_FETCH_LIMIT = 200;
const SIDEBAR_POLL_INTERVAL = 120_000; // refresh every 2 mins

type SidebarSession = TaggedSessionRow & { sessionId?: string; isPinned: boolean; unread: boolean; unreadAgentCount: number; pinLabel: string | null };

type SessionIndexListRow = {
  sessionKey: string; sessionId?: string | null; agentId: string | null; title: string | null;
  isPinned: boolean; pinLabel: string | null;
  unread?: boolean;
  unreadAgentCount?: number;
  kind: string | null; model: string | null; lastText: string | null;
  lastTextAt: string | null; updatedAt: string; createdAt: string;
};

function UnreadCountBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <>
      <span className="sr-only">{count} unread agent {count === 1 ? "message" : "messages"}</span>
      <span
        aria-hidden="true"
        data-sidebar-chat-unread-badge
        className="min-w-4 shrink-0 rounded-full bg-primary px-1 py-0.5 text-center text-[10px] font-medium leading-none tabular-nums text-primary-foreground"
      >
        {count > 99 ? "99+" : count}
      </span>
    </>
  );
}

function rowToSidebarSession(r: SessionIndexListRow): SidebarSession {
  const unreadAgentCount = Math.max(0, Number(r.unreadAgentCount ?? 0));
  return {
    key: r.sessionKey,
    sessionId: r.sessionId ?? undefined,
    kind: r.kind ?? "direct",
    label: r.title ?? undefined,
    lastMessagePreview: r.lastText ?? undefined,
    updatedAt: r.lastTextAt ? new Date(r.lastTextAt).getTime() : r.updatedAt ? new Date(r.updatedAt).getTime() : null,
    model: r.model ?? undefined,
    agentId: r.agentId ?? undefined,
    isPinned: !!r.isPinned,
    unread: unreadAgentCount > 0 || !!r.unread,
    unreadAgentCount,
    pinLabel: r.pinLabel ?? null,
  };
}

const SIDEBAR_PAGE = 40;

// Last-fetched lists per agent scope (module scope). A scope switch seeds the
// hook's state from here DURING render, so the new scope paints its own rows
// (cached, else empty) in the same commit as the switch: the old scope's rows
// never show under the new heading, and a revisited scope paints instantly
// instead of blanking for a network round trip -- the "sidebar blink" on
// agent pick. The fetch then refreshes the cache in the background.
type SidebarChatCursor = { sortAt: string; sessionKey: string };
type SidebarChatPagePayload = {
  sessions?: SessionIndexListRow[];
  nextCursor?: SidebarChatCursor | null;
  folderStats?: Record<string, ChatFolderStats>;
  folderPages?: Record<string, {
    sessions?: SessionIndexListRow[];
    nextCursor?: SidebarChatCursor | null;
  }>;
};
type SidebarFolderPageSeed = {
  sessions: SidebarSession[];
  nextCursor: SidebarChatCursor | null;
};
type SidebarScopeCache = {
  sessions: SidebarSession[];
  pinned: SidebarSession[];
  hasMore: boolean;
  nextCursor: SidebarChatCursor | null;
  folderStats: Record<string, ChatFolderStats>;
  folderPages: Record<string, SidebarFolderPageSeed>;
};
const SIDEBAR_SCOPE_CACHE = new Map<string, SidebarScopeCache>();

function sidebarScopeSeed(scopeKey: string, allScopeKey: string, unreadOnly: boolean): SidebarScopeCache | undefined {
  const cached = SIDEBAR_SCOPE_CACHE.get(scopeKey);
  if (cached || !unreadOnly) return cached;
  const all = SIDEBAR_SCOPE_CACHE.get(allScopeKey);
  if (!all) return undefined;
  return {
    sessions: all.sessions.filter((session) => session.unread),
    pinned: all.pinned,
    hasMore: all.hasMore,
    nextCursor: all.nextCursor,
    folderStats: all.folderStats,
    folderPages: all.folderPages,
  };
}

function markSidebarRowsRead(rows: SidebarSession[], sessionKey: string, remove: boolean): SidebarSession[] {
  let changed = false;
  const next: SidebarSession[] = [];
  for (const row of rows) {
    if (row.key !== sessionKey) {
      next.push(row);
      continue;
    }
    if (!row.unread && row.unreadAgentCount === 0 && !remove) {
      next.push(row);
      continue;
    }
    changed = true;
    if (!remove) next.push({ ...row, unread: false, unreadAgentCount: 0 });
  }
  return changed ? next : rows;
}

function markSidebarFolderSeedsRead(
  pages: Record<string, SidebarFolderPageSeed>,
  sessionKey: string,
  remove: boolean,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = markSidebarRowsRead(page.sessions, sessionKey, remove);
      if (sessions !== page.sessions) changed = true;
      return [folderId, sessions === page.sessions ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

function removeSidebarFolderSeedRows(
  pages: Record<string, SidebarFolderPageSeed>,
  removed: ReadonlySet<string>,
): Record<string, SidebarFolderPageSeed> {
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(pages).map(([folderId, page]) => {
      const sessions = page.sessions.filter((row) => !removed.has(row.key));
      if (sessions.length !== page.sessions.length) changed = true;
      return [folderId, sessions.length === page.sessions.length ? page : { ...page, sessions }];
    }),
  );
  return changed ? next : pages;
}

function useSidebarSessions(
  agents: { id: string }[],
  filterAgentId: string | null | undefined,
  projectId: string,
  unreadOnly: boolean,
  scopeReady: boolean,
  folderMembershipRevision: number,
  folderPrefetchIds: readonly string[],
  loadAllPinned: boolean,
) {
  const folderPrefetchKey = folderPrefetchIds.join("\u0000");
  const stableFolderPrefetchIds = useMemo(
    () => folderPrefetchKey ? folderPrefetchKey.split("\u0000") : [],
    [folderPrefetchKey],
  );
  const gw = useContext(GatewayContext);
  const resolvedAllScopeKey = `${filterAgentId ?? ""}::${projectId ?? ""}::all`;
  const allScopeKey = scopeReady ? resolvedAllScopeKey : "__pending__";
  const scopeKey = !scopeReady
    ? "__pending__"
    : unreadOnly
      ? `${filterAgentId ?? ""}::${projectId ?? ""}::unread`
      : allScopeKey;
  const initialSeed = scopeReady ? sidebarScopeSeed(scopeKey, allScopeKey, unreadOnly) : undefined;
  const [sessions, setSessions] = useState<SidebarSession[]>(() => initialSeed?.sessions ?? []);
  const [pinned, setPinned] = useState<SidebarSession[]>(() => initialSeed?.pinned ?? []);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(() => initialSeed?.hasMore ?? false);
  const [nextCursor, setNextCursor] = useState<SidebarChatCursor | null>(
    () => initialSeed?.nextCursor ?? null,
  );
  const [folderStats, setFolderStats] = useState<Record<string, ChatFolderStats>>(
    () => initialSeed?.folderStats ?? {},
  );
  const [prefetchedFolderPages, setPrefetchedFolderPages] = useState<
    Record<string, SidebarFolderPageSeed>
  >(() => initialSeed?.folderPages ?? {});
  const everLoadedRef = useRef(false);

  // Scope switch: adjust state during render (React's derived-state pattern)
  // rather than in an effect -- an effect lands one paint late, which is what
  // made the old opacity crossfade necessary in the first place.
  const [seededScope, setSeededScope] = useState(scopeKey);
  if (seededScope !== scopeKey) {
    setSeededScope(scopeKey);
    const cached = scopeReady ? sidebarScopeSeed(scopeKey, allScopeKey, unreadOnly) : undefined;
    setSessions(cached?.sessions ?? []);
    setPinned(cached?.pinned ?? []);
    setHasMore(cached?.hasMore ?? false);
    setNextCursor(cached?.nextCursor ?? null);
    setFolderStats(cached?.folderStats ?? {});
    setPrefetchedFolderPages(cached?.folderPages ?? {});
    setLoading(true);
    setLoadingMore(false);
  }
  const fetchRef = useRef(0);
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const nextCursorRef = useRef(nextCursor);
  nextCursorRef.current = nextCursor;
  const folderStatsRef = useRef(folderStats);
  folderStatsRef.current = folderStats;
  const prefetchedFolderPagesRef = useRef(prefetchedFolderPages);
  prefetchedFolderPagesRef.current = prefetchedFolderPages;
  const fetchedMembershipRevisionRef = useRef(folderMembershipRevision);
  const latestDoFetchRef = useRef<() => void>(() => {});
  // Collapse coincident triggers (mount + a session_index.updated event + the
  // poll arriving together) into a single round-trip — this is what produced
  // the duplicate recent+pinned bursts. pendingRef queues at most one trailing
  // refresh so a refresh that lands mid-flight (e.g. a pin/unpin) isn't lost.
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);
  const loadMoreInFlightRef = useRef(false);

  const hasAgents = agents.length > 0;

  const doFetch = useCallback(() => {
    if (!scopeReady) {
      setSessions([]); setPinned([]); setHasMore(false); setLoading(true); return;
    }
    if (!hasAgents || gw.status !== "connected") {
      setSessions([]); setPinned([]); setLoading(false); return;
    }
    if (inFlightRef.current) { pendingRef.current = true; return; }
    inFlightRef.current = true;
    const id = ++fetchRef.current;
    setLoading(true);
    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    const projectScope = { projectId };
    const cachedBeforeFetch = SIDEBAR_SCOPE_CACHE.get(scopeKey);
    const membershipChangedBeforeFetch =
      fetchedMembershipRevisionRef.current !== folderMembershipRevision;
    const shouldPrefetchFolders =
      membershipChangedBeforeFetch
      || cachedBeforeFetch === undefined
      || stableFolderPrefetchIds.some(
        (folderId) => cachedBeforeFetch.folderPages[folderId] === undefined,
      );
    const fetchPinned = async () => {
      const sessions: SessionIndexListRow[] = [];
      let offset = 0;
      while (true) {
        const response = await gw.request("session_index.list", {
          ...agentScope,
          ...projectScope,
          isPinned: true,
          isArchived: false,
          limit: PINNED_FETCH_LIMIT,
          offset,
          orderBy: "updatedAt",
          order: "desc",
          micro: true,
          includeTotal: false,
          excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
          excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
          allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
        });
        if (!response.ok || !response.payload) return response;
        const page = (response.payload as { sessions?: SessionIndexListRow[] }).sessions ?? [];
        sessions.push(...page);
        if (!loadAllPinned || page.length < PINNED_FETCH_LIMIT) {
          return { ok: true, payload: { sessions } };
        }
        offset += page.length;
      }
    };
    Promise.all([
      // Folder-aware native query: foldered chats never consume the Recent
      // page, and the aggregate is calculated without loading folder rows.
      gw.request("sidebar.chats.list", {
        ...agentScope,
        ...projectScope,
        folderId: null,
        unreadOnly,
        limit: SIDEBAR_PAGE,
        includeFolderStats: true,
        prefetchFolderIds: shouldPrefetchFolders
          ? stableFolderPrefetchIds
          : undefined,
        excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
        excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
        allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
      }),
      fetchPinned(),
    ]).then(
      ([recentRes, pinnedRes]) => {
        if (fetchRef.current !== id || activeScopeKeyRef.current !== scopeKey) return;
        const recentPayload = recentRes.ok && recentRes.payload
          ? recentRes.payload as SidebarChatPagePayload
          : {};
        const recentRows = recentPayload.sessions ?? [];
        const pinnedRows = (pinnedRes.ok && pinnedRes.payload
          ? ((pinnedRes.payload as { sessions?: SessionIndexListRow[] }).sessions ?? [])
          : []) as SessionIndexListRow[];
        const visible = (rows: SessionIndexListRow[]) =>
          rows.filter((r) => isSidebarSessionVisible(r.sessionKey, r.agentId));
        const refreshedHead = visible(recentRows).map(rowToSidebarSession);
        const nextPinned = visible(pinnedRows).map(rowToSidebarSession);
        const membershipChanged = membershipChangedBeforeFetch;
        fetchedMembershipRevisionRef.current = folderMembershipRevision;
        const cachedScope = SIDEBAR_SCOPE_CACHE.get(scopeKey);
        const previous = cachedScope?.sessions ?? sessionsRef.current;
        const preserveTail =
          !membershipChanged
          && cachedScope !== undefined
          && previous.length > SIDEBAR_PAGE;
        const nextSessions = preserveTail
          ? [
              ...refreshedHead,
              ...previous
                .slice(SIDEBAR_PAGE)
                .filter((row) => !refreshedHead.some((head) => head.key === row.key)),
            ]
          : refreshedHead;
        const refreshedCursor = recentPayload.nextCursor ?? null;
        const nextPageCursor = preserveTail ? nextCursorRef.current : refreshedCursor;
        const nextHasMore = nextPageCursor !== null;
        const nextFolderStats = recentPayload.folderStats ?? {};
        const nextFolderPages = recentPayload.folderPages
          ? Object.fromEntries(
              Object.entries(recentPayload.folderPages).map(([folderId, page]) => [
                folderId,
                {
                  sessions: (page.sessions ?? [])
                    .filter((row) => isSidebarSessionVisible(row.sessionKey, row.agentId))
                    .map(rowToSidebarSession),
                  nextCursor: page.nextCursor ?? null,
                },
              ]),
            )
          : cachedScope?.folderPages ?? prefetchedFolderPagesRef.current;
        const cache = {
          sessions: nextSessions,
          pinned: nextPinned,
          hasMore: nextHasMore,
          nextCursor: nextPageCursor,
          folderStats: nextFolderStats,
          folderPages: nextFolderPages,
        };
        SIDEBAR_SCOPE_CACHE.set(scopeKey, cache);
        everLoadedRef.current = true;
        setSessions(nextSessions);
        setPinned(nextPinned);
        setHasMore(nextHasMore);
        setNextCursor(nextPageCursor);
        setFolderStats(nextFolderStats);
        setPrefetchedFolderPages(nextFolderPages);
        setLoading(false);
      },
      () => {
        if (fetchRef.current !== id || activeScopeKeyRef.current !== scopeKey) return;
        everLoadedRef.current = true;
        setLoading(false);
      },
    ).finally(() => {
      inFlightRef.current = false;
      // Run the single queued trailing refresh, if one was coalesced.
      // Use the latest callback rather than this request's closure: the agent
      // scope may have changed while the request was in flight.
      if (pendingRef.current) { pendingRef.current = false; latestDoFetchRef.current(); }
    });
  }, [
    gw,
    hasAgents,
    loadAllPinned,
    filterAgentId,
    folderMembershipRevision,
    projectId,
    unreadOnly,
    scopeKey,
    scopeReady,
    stableFolderPrefetchIds,
  ]);
  latestDoFetchRef.current = doFetch;

  const loadMore = useCallback(() => {
    const cursor = nextCursorRef.current;
    if (
      !cursor
      || loadMoreInFlightRef.current
      || gw.status !== "connected"
      || !scopeReady
    ) {
      return;
    }
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    const requestScope = scopeKey;
    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    void gw.request("sidebar.chats.list", {
      ...agentScope,
      projectId,
      folderId: null,
      unreadOnly,
      limit: SIDEBAR_PAGE,
      cursor,
      excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
      excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
      allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
    }).then((response) => {
      if (activeScopeKeyRef.current !== requestScope) return;
      if (!response.ok || !response.payload) throw new Error("folder page unavailable");
      const payload = response.payload as SidebarChatPagePayload;
      const added = (payload.sessions ?? [])
        .filter((row) => isSidebarSessionVisible(row.sessionKey, row.agentId))
        .map(rowToSidebarSession);
      const current = sessionsRef.current;
      const known = new Set(current.map((row) => row.key));
      const nextSessions = [...current, ...added.filter((row) => !known.has(row.key))];
      const nextPageCursor = payload.nextCursor ?? null;
      const nextHasMore = nextPageCursor !== null;
      sessionsRef.current = nextSessions;
      nextCursorRef.current = nextPageCursor;
      SIDEBAR_SCOPE_CACHE.set(requestScope, {
        sessions: nextSessions,
        pinned: pinnedRef.current,
        hasMore: nextHasMore,
        nextCursor: nextPageCursor,
        folderStats: folderStatsRef.current,
        folderPages: prefetchedFolderPages,
      });
      setSessions(nextSessions);
      setNextCursor(nextPageCursor);
      setHasMore(nextHasMore);
    }).finally(() => {
      loadMoreInFlightRef.current = false;
      if (activeScopeKeyRef.current === requestScope) setLoadingMore(false);
    });
  }, [
    filterAgentId,
    gw,
    prefetchedFolderPages,
    projectId,
    scopeKey,
    scopeReady,
    unreadOnly,
  ]);

  // Opening a row is visibly read in the same interaction. The existing
  // surface-presence attach persists it server-side; this only avoids waiting
  // for the lightweight read event to return through the shared event stream.
  const markReadLocal = useCallback((sessionKey: string) => {
    setSessions((rows) => markSidebarRowsRead(rows, sessionKey, unreadOnly));
    setPinned((rows) => markSidebarRowsRead(rows, sessionKey, false));
    const updateCache = (cacheKey: string, remove: boolean) => {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (!cached) return;
      SIDEBAR_SCOPE_CACHE.set(cacheKey, {
        ...cached,
        sessions: markSidebarRowsRead(cached.sessions, sessionKey, remove),
        pinned: markSidebarRowsRead(cached.pinned, sessionKey, false),
        folderPages: markSidebarFolderSeedsRead(
          cached.folderPages,
          sessionKey,
          remove,
        ),
      });
    };
    updateCache(scopeKey, unreadOnly);
    if (allScopeKey !== scopeKey) updateCache(allScopeKey, false);
  }, [allScopeKey, scopeKey, unreadOnly]);

  const removeLocal = useCallback((sessionKeys: Iterable<string>) => {
    const removed = new Set(sessionKeys);
    if (removed.size === 0) return;
    const removeRows = (rows: SidebarSession[]) =>
      rows.filter((row) => !removed.has(row.key));
    setSessions((rows) => removeRows(rows));
    setPinned((rows) => removeRows(rows));
    for (const cacheKey of [scopeKey, allScopeKey]) {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (!cached) continue;
      SIDEBAR_SCOPE_CACHE.set(cacheKey, {
        ...cached,
        sessions: removeRows(cached.sessions),
        pinned: removeRows(cached.pinned),
        folderPages: removeSidebarFolderSeedRows(cached.folderPages, removed),
      });
    }
  }, [allScopeKey, scopeKey]);

  // Initial fetch + refetch on gateway reconnect
  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  // Light polling so new chats appear without manual refresh
  useEffect(() => {
    const timer = setInterval(doFetch, SIDEBAR_POLL_INTERVAL);
    return () => clearInterval(timer);
  }, [doFetch]);

  // Refetch immediately when session_index changes (pin/unpin, title rename, etc.)
  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated" || event.type === "session_index.read") doFetch();
  }, [doFetch]));

  // Engram deliberately bypasses generic plugin hooks and their index events.
  // Its terminal gateway lifecycle event follows the native catalogue write.
  useEffect(
    () => gw.on("sessions.changed", (event) => {
      if (isEngramTerminalSessionChange(event)) doFetch();
    }),
    [gw, doFetch],
  );

  // initialLoading: nothing has EVER loaded this mount and no cache seeded any
  // rows -- the only case where the whole list area (incl. the agent switcher)
  // may render blank. A scope switch mid-session must NOT trip this.
  const initialLoading = loading && !everLoadedRef.current && sessions.length === 0 && pinned.length === 0;
  return {
    sessions,
    pinned,
    loading,
    loadingMore,
    initialLoading,
    hasMore,
    folderStats,
    prefetchedFolderPages,
    loadMore,
    markReadLocal,
    removeLocal,
    refetch: doFetch,
  };
}

type SidebarFolderPage = FolderPageStatus & {
  sessions: SidebarSession[];
  nextCursor: SidebarChatCursor | null;
};
const EMPTY_SIDEBAR_FOLDER_PAGES: Record<string, SidebarFolderPage> = {};

function useSidebarFolderPages({
  agents,
  filterAgentId,
  projectId,
  unreadOnly,
  scopeReady,
  membershipRevision,
  prefetchedPages,
  prefetching,
  prefetchFolderIds,
}: {
  agents: { id: string }[];
  filterAgentId: string | null | undefined;
  projectId: string;
  unreadOnly: boolean;
  scopeReady: boolean;
  membershipRevision: number;
  prefetchedPages: Readonly<Record<string, SidebarFolderPageSeed>>;
  prefetching: boolean;
  prefetchFolderIds: readonly string[];
}) {
  const gw = useContext(GatewayContext);
  const scopeKey = `${filterAgentId ?? ""}::${projectId}::${
    unreadOnly ? "unread" : "all"
  }::${membershipRevision}`;
  const [scopedPages, setScopedPages] = useState<{
    scopeKey: string;
    pages: Record<string, SidebarFolderPage>;
  }>({ scopeKey, pages: {} });
  if (scopedPages.scopeKey !== scopeKey) {
    setScopedPages({ scopeKey, pages: {} });
  }
  const pages = scopedPages.scopeKey === scopeKey
    ? scopedPages.pages
    : EMPTY_SIDEBAR_FOLDER_PAGES;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const hasAgents = agents.length > 0;
  const prefetchFolderKey = prefetchFolderIds.join("\u0000");
  const prefetchFolderSet = useMemo(
    () => new Set(prefetchFolderKey ? prefetchFolderKey.split("\u0000") : []),
    [prefetchFolderKey],
  );

  useEffect(() => {
    if (activeScopeKeyRef.current !== scopeKey) return;
    const entries = Object.entries(prefetchedPages);
    if (entries.length === 0) return;
    const nextPages = { ...pagesRef.current };
    for (const [folderId, seed] of entries) {
      const current = nextPages[folderId];
      const preserveTail = current?.loaded && current.sessions.length > SIDEBAR_PAGE;
      const sessions = preserveTail
        ? [
            ...seed.sessions,
            ...current.sessions
              .slice(SIDEBAR_PAGE)
              .filter((row) => !seed.sessions.some((head) => head.key === row.key)),
          ]
        : seed.sessions;
      const nextCursor = preserveTail ? current.nextCursor : seed.nextCursor;
      nextPages[folderId] = {
        sessions,
        nextCursor,
        loaded: true,
        loading: false,
        hasMore: nextCursor !== null,
      };
    }
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [prefetchedPages, scopeKey]);

  const requestPage = useCallback((folderId: string, append: boolean) => {
    const current = pagesRef.current[folderId];
    if (
      !scopeReady
      || !hasAgents
      || gw.status !== "connected"
      || current?.loading
      || (!append && prefetching && prefetchFolderSet.has(folderId))
      || (append && (!current?.loaded || !current.nextCursor))
      || (!append && current?.loaded)
    ) {
      return;
    }
    const cursor = append ? current?.nextCursor : null;
    const requestScope = scopeKey;
    const loadingPage: SidebarFolderPage = {
      sessions: current?.sessions ?? [],
      nextCursor: current?.nextCursor ?? null,
      loaded: current?.loaded ?? false,
      loading: true,
      hasMore: current?.hasMore ?? false,
    };
    pagesRef.current = { ...pagesRef.current, [folderId]: loadingPage };
    setScopedPages((state) => state.scopeKey === requestScope
      ? { ...state, pages: { ...state.pages, [folderId]: loadingPage } }
      : state);

    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    void gw.request("sidebar.chats.list", {
      ...agentScope,
      projectId,
      folderId,
      unreadOnly,
      limit: SIDEBAR_PAGE,
      cursor: cursor ?? undefined,
      excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
      excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
      allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
    }).then((response) => {
      if (
        !response.ok
        || !response.payload
        || activeScopeKeyRef.current !== requestScope
      ) {
        return;
      }
      const payload = response.payload as SidebarChatPagePayload;
      const added = (payload.sessions ?? [])
        .filter((row) => isSidebarSessionVisible(row.sessionKey, row.agentId))
        .map(rowToSidebarSession);
      const previousRows = append ? (pagesRef.current[folderId]?.sessions ?? []) : [];
      const known = new Set(previousRows.map((row) => row.key));
      const nextCursor = payload.nextCursor ?? null;
      const nextPage: SidebarFolderPage = {
        sessions: [...previousRows, ...added.filter((row) => !known.has(row.key))],
        nextCursor,
        loaded: true,
        loading: false,
        hasMore: nextCursor !== null,
      };
      pagesRef.current = { ...pagesRef.current, [folderId]: nextPage };
      setScopedPages((state) => state.scopeKey === requestScope
        ? { ...state, pages: { ...state.pages, [folderId]: nextPage } }
        : state);
    }).catch(() => {
      if (activeScopeKeyRef.current !== requestScope) return;
      const failedPage: SidebarFolderPage = {
        ...(pagesRef.current[folderId] ?? loadingPage),
        loading: false,
      };
      pagesRef.current = { ...pagesRef.current, [folderId]: failedPage };
      setScopedPages((state) => state.scopeKey === requestScope
        ? { ...state, pages: { ...state.pages, [folderId]: failedPage } }
        : state);
    });
  }, [
    filterAgentId,
    gw,
    hasAgents,
    projectId,
    prefetchFolderSet,
    prefetching,
    scopeKey,
    scopeReady,
    unreadOnly,
  ]);

  const ensureFolder = useCallback(
    (folderId: string) => requestPage(folderId, false),
    [requestPage],
  );
  const loadMoreFolder = useCallback(
    (folderId: string) => requestPage(folderId, true),
    [requestPage],
  );
  const markReadLocal = useCallback((sessionKey: string) => {
    const currentPages = pagesRef.current;
    let changed = false;
    const nextPages: Record<string, SidebarFolderPage> = {};
    for (const [folderId, page] of Object.entries(currentPages)) {
      const nextRows = markSidebarRowsRead(page.sessions, sessionKey, unreadOnly);
      if (nextRows !== page.sessions) changed = true;
      nextPages[folderId] = nextRows === page.sessions
        ? page
        : { ...page, sessions: nextRows };
    }
    if (!changed) return;
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [scopeKey, unreadOnly]);
  const removeLocal = useCallback((sessionKeys: Iterable<string>) => {
    const removed = new Set(sessionKeys);
    if (removed.size === 0) return;
    const nextPages = Object.fromEntries(
      Object.entries(pagesRef.current).map(([folderId, page]) => [
        folderId,
        {
          ...page,
          sessions: page.sessions.filter((row) => !removed.has(row.key)),
        },
      ]),
    );
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [scopeKey]);

  const folderSessions = useMemo(
    () => Object.values(pages).flatMap((page) => page.sessions),
    [pages],
  );
  const folderPageStatus = useMemo(
    () => {
      const status = Object.fromEntries(
        Object.entries(pages).map(([folderId, page]) => [
          folderId,
          {
            loaded: page.loaded,
            loading: page.loading,
            hasMore: page.hasMore,
          },
        ]),
      );
      if (prefetching) {
        for (const folderId of prefetchFolderSet) {
          status[folderId] ??= {
            loaded: false,
            loading: true,
            hasMore: false,
          };
        }
      }
      return status;
    },
    [pages, prefetchFolderSet, prefetching],
  );

  return {
    folderSessions,
    folderPageStatus,
    ensureFolder,
    loadMoreFolder,
    markReadLocal,
    removeLocal,
  };
}

// Sidebar recent chats -- native scroll with sticky day headers + pin toggle

function displayTitle(raw: string): string {
  return raw === "..." || raw === "\u2026" ? "Unknown chat" : raw;
}

function SidebarSelectionCheckbox({
  selected,
  disabled,
}: {
  selected: boolean;
  disabled: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
        disabled
          ? "border-muted-foreground/25 bg-muted/30"
          : selected
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground/60 bg-background"
      }`}
    >
      {selected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
    </span>
  );
}

function SidebarChatSelectButton({
  title,
  selectionMode,
  selected,
  disabled,
  active,
  icon,
  onBeginSelection,
  onSelectionClick,
  onSelectionPointerDown,
  onSelectionPointerEnter,
}: {
  title: string;
  selectionMode: boolean;
  selected: boolean;
  disabled: boolean;
  active: boolean;
  icon: ReactNode;
  onBeginSelection: () => void;
  onSelectionClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onSelectionPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onSelectionPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-sidebar-touch-target
      disabled={disabled}
      aria-label={`${selected ? "Deselect" : "Select"} ${title}`}
      aria-pressed={selectionMode ? selected : undefined}
      title={`Select ${title}`}
      onClick={(event) => {
        event.stopPropagation();
        if (selectionMode) onSelectionClick(event);
        else onBeginSelection();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        if (selectionMode) onSelectionPointerDown(event);
      }}
      onPointerEnter={(event) => {
        if (selectionMode) onSelectionPointerEnter(event);
      }}
      className={`shrink-0 py-1.5 pl-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        disabled
          ? "cursor-not-allowed text-muted-foreground"
          : active
            ? "text-sidebar-primary-foreground"
            : "text-brand-icon"
      }`}
    >
      {selectionMode
        ? <SidebarSelectionCheckbox selected={selected} disabled={disabled} />
        : icon}
    </button>
  );
}

type SessionMenuAction = "select" | "pin" | "unpin" | "rename" | "fork" | "hide" | "delete";

// One action list drives both the hover ⋮ dropdown and the row's right-click
// menu. Project and folder move actions slot in above Delete.
function sessionRowActions(
  isPinned: boolean,
  onAction: (a: SessionMenuAction) => void,
  moveActions: RowAction[] = [],
): RowAction[] {
  return [
    { key: "select", label: "Select", icon: CheckSquare, onSelect: () => onAction("select") },
    { key: "pin", label: isPinned ? "Unpin" : "Pin", icon: Pin, separatorBefore: true, onSelect: () => onAction(isPinned ? "unpin" : "pin") },
    { key: "rename", label: "Rename", icon: Pencil, onSelect: () => onAction("rename") },
    { key: "fork", label: "Fork", icon: GitFork, onSelect: () => onAction("fork") },
    { key: "hide", label: "Hide", icon: Archive, onSelect: () => onAction("hide") },
    ...moveActions,
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => onAction("delete") },
  ];
}

const PINS_DEFAULT = 6;

interface SidebarRecentChatsProps {
  agents: AgentEntry[];
  agentsReady: boolean;
  onNavigate?: () => void;
  menuPulse?: number;
  onPickerActivity?: () => void;
  topContent?: ReactNode;
}

export function SidebarRecentChats({ agents, agentsReady, onNavigate, menuPulse, onPickerActivity, topContent }: SidebarRecentChatsProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { activeSession, continueSession, forkSession, resetChat, selectedAgentId, setSelectedAgentId } = useSession();
  const gw = useContext(GatewayContext);
  const { settings: chatFolderSettings } = useSiteSettings();
  const {
    enabled: projectsEnabled,
    projects,
    selectedProjectId,
  } = useProject();
  // Sidebar chat folders are server-backed and isolated to the selected
  // project. There is deliberately no all-projects folder scope.
  const folders = useChatFolders(chatFolderSettings.userName, selectedProjectId);
  const folderTreeRef = useRef<FolderTreeHandle>(null);
  const beginNewFolder = () => {
    if (!folders.foldersHidden) {
      folderTreeRef.current?.beginNew();
      return;
    }
    folders.setFoldersHidden(false);
    requestAnimationFrame(() => folderTreeRef.current?.beginNew());
  };
  const [unreadOnly, setUnreadOnly] = useState(false);
  const sidebarAgents = useMemo(() => filterSessionBrowsableAgents(agents), [agents]);

  // Highlight the open chat's row from the URL so selection moves in the same
  // render as navigation. activeSession is only a fallback for legacy paths;
  // new-chat routes deliberately clear the highlight. Keys are lowercased
  // because deep-linked URLs can differ in case from the index.
  const onChatSurface = location.pathname === "/" || location.pathname === "/chat" || location.pathname.startsWith("/chat/");
  const activeKey = onChatSurface && !isNewChatPath(location.pathname)
    ? (sessionKeyFromChatPath(location.pathname) ?? activeSession?.key)?.toLowerCase()
    : undefined;

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [selectionBusyAction, setSelectionBusyAction] = useState<SidebarSelectionBusyAction>(null);
  const [draggedChatKeys, setDraggedChatKeys] = useState<string[]>([]);
  const [pinnedDropTarget, setPinnedDropTarget] = useState<{
    key: string;
    position: "before" | "after";
  } | null>(null);
  useEffect(() => {
    if (draggedChatKeys.length === 0) setPinnedDropTarget(null);
  }, [draggedChatKeys.length]);
  const [deleteSelectionOpen, setDeleteSelectionOpen] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<SidebarDeleteProgress | null>(null);
  const {
    activeSessionKeys,
    refresh: refreshActiveSessionKeys,
  } = useActiveSessionKeys(selectionMode);
  const routeAgentId = sidebarAgentIdForPath(location.pathname, null);
  const requestedAgentId = routeAgentId ?? selectedAgentId;
  const agentScope = resolveSidebarAgentScope(sidebarAgents, requestedAgentId, agentsReady);
  const projectSelectedAgentId = agentScope.agentId;
  const folderPrefetchIds = useMemo(
    () => folders.foldersHidden
      ? []
      : orderedFolderRows(folders.folders)
        .slice(0, 10)
        .map(({ folder }) => folder.id),
    [folders.folders, folders.foldersHidden],
  );
  const folderIdsKey = useMemo(
    () => folders.folders.map((folder) => folder.id).join("\u0000"),
    [folders.folders],
  );
  const folderMembershipRef = useRef({
    assign: folders.assign,
    folderIdsKey,
    revision: 0,
  });
  if (
    folderMembershipRef.current.assign !== folders.assign
    || folderMembershipRef.current.folderIdsKey !== folderIdsKey
  ) {
    folderMembershipRef.current = {
      assign: folders.assign,
      folderIdsKey,
      revision: folderMembershipRef.current.revision + 1,
    };
  }
  const folderMembershipRevision = folderMembershipRef.current.revision;
  const {
    sessions: recentSessions,
    pinned,
    loading,
    loadingMore,
    initialLoading,
    hasMore,
    folderStats: directFolderStats,
    prefetchedFolderPages,
    loadMore,
    markReadLocal,
    removeLocal: removeRecentLocal,
    refetch,
  } = useSidebarSessions(
    agentsReady ? sidebarAgents : [],
    projectSelectedAgentId,
    selectedProjectId,
    unreadOnly,
    agentScope.ready,
    folderMembershipRevision,
    folderPrefetchIds,
    folders.pinnedMode === "expanded",
  );
  const {
    folderSessions,
    folderPageStatus,
    ensureFolder,
    loadMoreFolder,
    markReadLocal: markFolderReadLocal,
    removeLocal: removeFolderLocal,
  } = useSidebarFolderPages({
    agents: agentsReady ? sidebarAgents : [],
    filterAgentId: projectSelectedAgentId,
    projectId: selectedProjectId,
    unreadOnly,
    scopeReady: agentScope.ready,
    membershipRevision: folderMembershipRevision,
    prefetchedPages: prefetchedFolderPages,
    prefetching: loading,
    prefetchFolderIds: folderPrefetchIds,
  });
  const sessions = useMemo(() => {
    const known = new Set(recentSessions.map((session) => session.key));
    return [
      ...recentSessions,
      ...folderSessions.filter((session) => !known.has(session.key)),
    ];
  }, [folderSessions, recentSessions]);
  const folderStats = useMemo(
    () => aggregateFolderStats(folders.folders, directFolderStats),
    [directFolderStats, folders.folders],
  );
  // When the chat surface has scoped us to one agent, label the recent group
  // with that agent's name so it's clear why the list is filtered. Off the
  // chat surface (selectedAgentId null) we drop the suffix entirely.
  const filterAgent = useMemo(
    () => sidebarAgents.find((agent) => agent.id === projectSelectedAgentId),
    [sidebarAgents, projectSelectedAgentId],
  );
  const filterAgentName = projectSelectedAgentId
    ? filterAgent?.name || filterAgent?.identity?.name || projectSelectedAgentId
    : null;

  // A project switch can leave the previous project's agent in the shared
  // session scope. Render from the validated selection immediately, then
  // clean the stale value after the authoritative membership lookup settles.
  // Agent-detail and new-chat routes are separate immediate intent and must
  // not clear the persisted selection while their agent is being resolved.
  useEffect(() => {
    if (routeAgentId || !agentsReady || !selectedAgentId || projectSelectedAgentId) return;
    setSelectedAgentId(sidebarAgents.some((agent) => agent.id === "main") ? "main" : null);
  }, [agentsReady, sidebarAgents, projectSelectedAgentId, routeAgentId, selectedAgentId, setSelectedAgentId]);

  const [pickingAgent, setPickingAgent] = useState(false);
  // Clicking anything in the nav above collapses the picker back to the chat
  // list: navigations via the route, non-navigating interactions (menu
  // section toggles, New-chat-on-blank-chat) via the menuPulse counter.
  useEffect(() => {
    setPickingAgent(false);
  }, [location.pathname, menuPulse]);
  const scopeLabel = !agentsReady ? "Loading agents..." : projectSelectedAgentId ? filterAgentName : "All agents";
  const { usage } = useAgentUsage();
  const rankedAgents = useMemo(
    () => agentsReady ? rankAgentsByUsage(sidebarAgents, usage, ["main", "general", "passthrough"]) : [],
    [agentsReady, sidebarAgents, usage],
  );
  const pickAgent = useCallback((id: string | null) => {
    // A pick is a nav interaction too: collapse any open menu section above.
    onPickerActivity?.();
    setSelectedAgentId(id);
    setPickingAgent(false);
    // On a blank chat, picking a chat-capable agent also swaps who the composer
    // writes to. Read-only agents such as Engram only scope the transcript list.
    // deep-link the agent and let Index's /chat/<agent-id> effect select it
    // (main canonicalises back to bare /chat there). Agent-detail pages mirror
    // the same selection into their route. With a session open, or on any
    // ordinary page, the pick only scopes this list and never tears down the
    // current content. "All agents" clears an agent-specific blank-chat URL
    // so that stale route intent cannot immediately select that agent again.
    const agentPagePath = agentPagePathForSelection(location.pathname, id);
    if (agentPagePath) {
      navigate(agentPagePath, { replace: true });
    } else if (isNewChatPath(location.pathname) && (id === null || canChatWithAgent(id))) {
      navigate(newChatPathForSelection(id), { replace: true });
    }
  }, [onPickerActivity, setSelectedAgentId, navigate, location.pathname]);

  // No crossfade on scope change any more: useSidebarSessions seeds the new
  // scope's rows (cached, else empty) DURING the switch render, so the old
  // scope's rows can never paint under the new heading -- the case the old
  // fade-out-wait-fade-in existed to hide. A cached scope swaps instantly; a
  // cold one shows an empty list until its first fetch lands.

  // Pinned items come from a dedicated `isPinned: true` query so they're not
  // limited to the recent-chats window.
  const serverPinnedSessions = pinned;
  const pinnedKeys = useMemo(() => new Set(serverPinnedSessions.map((s) => s.key)), [serverPinnedSessions]);

  // Track in-flight pin/unpin for spinner feedback
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());

  // Optimistic pin/unpin state so the UI updates instantly
  const [optimisticPins, setOptimisticPins] = useState<Set<string>>(new Set());
  const [optimisticUnpins, setOptimisticUnpins] = useState<Set<string>>(new Set());
  const effectivePinnedKeys = useMemo(() => {
    const merged = new Set(pinnedKeys);
    optimisticPins.forEach((k) => merged.add(k));
    optimisticUnpins.forEach((k) => merged.delete(k));
    return merged;
  }, [pinnedKeys, optimisticPins, optimisticUnpins]);

  // Pinned sessions (includes optimistic pins, excludes optimistic unpins)
  const pinnedSessions = useMemo(() => {
    const fromServer = serverPinnedSessions.filter((s) => !optimisticUnpins.has(s.key));
    const extra = sessions.filter((s) => optimisticPins.has(s.key) && !pinnedKeys.has(s.key));
    return orderRowsByKeys([...fromServer, ...extra], folders.pinnedOrder);
  }, [
    serverPinnedSessions,
    sessions,
    optimisticPins,
    optimisticUnpins,
    pinnedKeys,
    folders.pinnedOrder,
  ]);

  // Clear optimistic state once server catches up
  useEffect(() => {
    if (optimisticPins.size === 0 && optimisticUnpins.size === 0) return;
    setOptimisticPins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (!pinnedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
    setOptimisticUnpins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (pinnedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
  }, [pinnedKeys, optimisticPins, optimisticUnpins]);

  // Exclude pinned sessions from the recent groups to avoid duplicates
  const unpinnedSessions = useMemo(() => sessions.filter((s) => !effectivePinnedKeys.has(s.key)), [sessions, effectivePinnedKeys]);
  // A chat assigned to a folder is drawn under that folder instead of in the day
  // groups. folderOf returns null for a dangling assignment, so a chat whose
  // folder is gone falls back into Recent rather than disappearing.
  const rowsByFolder = useMemo(() => {
    const map = new Map<string, TaggedSessionRow[]>();
    for (const s of unpinnedSessions) {
      const fid = folders.folderOf(s.key);
      if (!fid) continue;
      const rows = map.get(fid);
      if (rows) rows.push(s);
      else map.set(fid, [s]);
    }
    return map;
  }, [unpinnedSessions, folders]);
  const unfiledSessions = useMemo(
    () => unpinnedSessions.filter((s) => !folders.folderOf(s.key)),
    [unpinnedSessions, folders],
  );
  const groups = useMemo(() => groupByDay(unfiledSessions), [unfiledSessions]);
  const activeFolderId = useMemo(() => {
    if (!activeKey) return null;
    const assignedSessionKey = Object.keys(folders.assign).find(
      (sessionKey) => sessionKey.toLowerCase() === activeKey,
    );
    return assignedSessionKey ? folders.folderOf(assignedSessionKey) : null;
  }, [activeKey, folders]);

  const visiblePins = useMemo(
    () => folders.pinnedMode === "minimized"
      ? []
      : folders.pinnedMode === "expanded"
        ? pinnedSessions
        : pinnedSessions.slice(0, PINS_DEFAULT),
    [folders.pinnedMode, pinnedSessions],
  );
  const nextPinnedMode = nextPinnedDisplayMode(
    folders.pinnedMode,
    pinnedSessions.length > PINS_DEFAULT,
  );
  const pinnedModeLabel = folders.pinnedMode === "expanded"
    ? "All"
    : folders.pinnedMode === "minimized"
      ? "Hidden"
      : "Show";
  const visibleFolderSessions = useMemo(
    () => folders.foldersHidden
      ? []
      : visibleFolderIds(folders.folders)
        .flatMap((folderId) => rowsByFolder.get(folderId) ?? []),
    [folders.folders, folders.foldersHidden, rowsByFolder],
  );
  // Visual order: pins, then folders, then the day groups. Foldered rows must
  // stay in here or multi-select and range selection would skip them. Only
  // expanded folder rows belong in the range because collapsed chats are not
  // visible to the operator.
  const displayedSessions = useMemo(
    () => [
      ...visiblePins,
      ...visibleFolderSessions,
      ...groups.flatMap((group) => group.sessions),
    ],
    [groups, visibleFolderSessions, visiblePins],
  );
  const displayedSessionsByKey = useMemo(
    () => new Map(displayedSessions.map((session) => [session.key, session])),
    [displayedSessions],
  );
  // Keep the full loaded scope separate from visual order. Collapsing a folder
  // hides its rows but must not discard their selection.
  const availableSessionsByKey = useMemo(
    () => new Map(
      [...sessions, ...pinnedSessions].map((session) => [session.key, session]),
    ),
    [pinnedSessions, sessions],
  );
  const availableSessionKeys = useMemo(
    () => new Set(availableSessionsByKey.keys()),
    [availableSessionsByKey],
  );
  const activeKeyLookup = useMemo(
    () => new Set([...activeSessionKeys].map((key) => key.toLowerCase())),
    [activeSessionKeys],
  );
  const selectionOrder = useMemo(
    () => displayedSessions
      .filter((session) => (
        !isEngramSession(session.key, session.agentId)
        && !activeKeyLookup.has(session.key.toLowerCase())
      ))
      .map((session) => session.key),
    [activeKeyLookup, displayedSessions],
  );
  const selectionAnchorRef = useRef<string | null>(null);
  const selectionDragRef = useRef<{ selecting: boolean } | null>(null);
  const suppressSelectionClickRef = useRef<string | null>(null);
  const deleteCancelRequestedRef = useRef(false);
  const selectionScopeRef = useRef(
    `${selectedProjectId}:${projectSelectedAgentId ?? "*"}:${unreadOnly}`,
  );

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    selectionDragRef.current = null;
    suppressSelectionClickRef.current = null;
    setSelectedKeys(new Set());
    setSelectionMode(false);
    setDraggedChatKeys([]);
    setDeleteSelectionOpen(false);
  }, []);

  const setChatSelected = useCallback((sessionKey: string, selected: boolean) => {
    const session = displayedSessionsByKey.get(sessionKey);
    if (
      !session
      || isEngramSession(session.key, session.agentId)
      || activeKeyLookup.has(sessionKey.toLowerCase())
    ) {
      return;
    }
    setSelectedKeys((previous) => {
      if (previous.has(sessionKey) === selected) return previous;
      const next = new Set(previous);
      if (selected) next.add(sessionKey);
      else next.delete(sessionKey);
      return next;
    });
  }, [activeKeyLookup, displayedSessionsByKey]);

  const beginSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sessionKey: string,
    selected: boolean,
  ) => {
    if (
      event.pointerType === "touch"
      || event.button > 0
      || selected
      || event.shiftKey
      || event.ctrlKey
      || event.metaKey
      || selectionBusyAction !== null
    ) {
      return;
    }
    event.preventDefault();
    const selecting = !selected;
    selectionDragRef.current = { selecting };
    suppressSelectionClickRef.current = sessionKey;
    selectionAnchorRef.current = sessionKey;
    setChatSelected(sessionKey, selecting);
  }, [selectionBusyAction, setChatSelected]);

  const continueSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    const drag = selectionDragRef.current;
    if (
      !drag
      || event.pointerType === "touch"
      || ((event.buttons || 1) & 1) === 0
      || selectionBusyAction !== null
    ) {
      return;
    }
    event.preventDefault();
    suppressSelectionClickRef.current = sessionKey;
    setChatSelected(sessionKey, drag.selecting);
  }, [selectionBusyAction, setChatSelected]);

  const clickSelection = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    if (selectionBusyAction !== null) return;
    if (suppressSelectionClickRef.current === sessionKey) {
      suppressSelectionClickRef.current = null;
      return;
    }
    setSelectedKeys((previous) => nextSidebarChatSelection({
      selectedKeys: previous,
      selectionOrder,
      sessionKey,
      anchorKey: selectionAnchorRef.current,
      shiftKey: event.shiftKey,
      additive: event.ctrlKey || event.metaKey,
    }));
    selectionAnchorRef.current = sessionKey;
  }, [selectionBusyAction, selectionOrder]);

  useEffect(() => {
    const endSelectionDrag = () => {
      selectionDragRef.current = null;
      window.setTimeout(() => {
        suppressSelectionClickRef.current = null;
      }, 0);
    };
    window.addEventListener("pointerup", endSelectionDrag);
    window.addEventListener("pointercancel", endSelectionDrag);
    window.addEventListener("blur", endSelectionDrag);
    return () => {
      window.removeEventListener("pointerup", endSelectionDrag);
      window.removeEventListener("pointercancel", endSelectionDrag);
      window.removeEventListener("blur", endSelectionDrag);
    };
  }, []);

  useEffect(() => {
    if (!selectionMode) return;
    setSelectedKeys((previous) => retainAvailableSidebarChatSelection({
      selectedKeys: previous,
      availableKeys: availableSessionKeys,
      activeKeys: activeKeyLookup,
    }));
  }, [activeKeyLookup, availableSessionKeys, selectionMode]);

  useEffect(() => {
    const scope = `${selectedProjectId}:${projectSelectedAgentId ?? "*"}:${unreadOnly}`;
    if (scope === selectionScopeRef.current) return;
    selectionScopeRef.current = scope;
    if (selectionMode && selectionBusyAction === null) clearSelection();
  }, [
    clearSelection,
    projectSelectedAgentId,
    selectedProjectId,
    selectionBusyAction,
    selectionMode,
    unreadOnly,
  ]);

  // Stops a context-menu-dismissing click from also opening the session
  // under the cursor (same guard as WorkspaceEntry's menuClosedAtRef).
  const menuClosedAtRef = useRef(0);
  const cancelScheduledOpenRef = useRef<(() => void) | null>(null);
  const scheduledOpenKeyRef = useRef<string | null>(null);
  useEffect(() => () => {
    cancelScheduledOpenRef.current?.();
    cancelScheduledOpenRef.current = null;
    scheduledOpenKeyRef.current = null;
    finishSidebarNavigation();
  }, []);

  const openSession = (key: string, target: HTMLElement) => {
    if (Date.now() - menuClosedAtRef.current < 200) return;
    const finishOpen = () => {
      if (scheduledOpenKeyRef.current === key) {
        cancelScheduledOpenRef.current = null;
        scheduledOpenKeyRef.current = null;
      }
      markReadLocal(key);
      markFolderReadLocal(key);
      void continueSession(key);
      pushSidebarChatHistoryEntry(navigate, key);
      // Tell the parent shell we've navigated so it can dismiss any
      // overlay it's hosting us inside. On desktop the prop is unset
      // and this is a no-op; in the phone drawer the parent passes its
      // close callback so the chat isn't hidden behind navigation.
      onNavigate?.();
    };

    if (
      cancelScheduledOpenRef.current &&
      scheduledOpenKeyRef.current?.toLowerCase() === key.toLowerCase()
    ) {
      return;
    }
    if (cancelScheduledOpenRef.current) {
      cancelScheduledOpenRef.current();
      cancelScheduledOpenRef.current = null;
      scheduledOpenKeyRef.current = null;
      finishSidebarNavigation();
    }
    if (key.toLowerCase() === activeKey) {
      finishOpen();
      return;
    }

    beginSidebarChatNavigation(target);
    const cancelEarlyOpen = beginEarlyChatOpen(gw, key);
    // Let the browser paint the selected row and blank chat pane before React
    // starts the comparatively expensive routed chat-tree commit. The atomic
    // transcript open runs during that frame and transfers to useChatSync.
    const cancelAfterPaint = afterNextPaint(finishOpen);
    scheduledOpenKeyRef.current = key;
    cancelScheduledOpenRef.current = () => {
      cancelAfterPaint();
      cancelEarlyOpen?.();
      if (scheduledOpenKeyRef.current === key) {
        scheduledOpenKeyRef.current = null;
      }
    };
  };

  const pinChats = useCallback(async (sessionKeys: readonly string[]) => {
    const chats = [...new Set(sessionKeys)].flatMap((key) => {
      if (effectivePinnedKeys.has(key)) return [];
      const session = availableSessionsByKey.get(key);
      if (!session) return [];
      const rawTitle = sessionTitle(session);
      return [{ key, title: displayTitle(rawTitle) }];
    });
    if (chats.length === 0) return;

    const chatKeys = chats.map((chat) => chat.key);
    setBusyKeys((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticPins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticUnpins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.delete(key));
      return next;
    });

    try {
      const results = await Promise.allSettled(chats.map(async (chat) => {
        const response = await gw.request("session_index.pin", {
          sessionKey: chat.key,
          label: chat.title,
        });
        if (!response.ok) {
          throw new Error(response.error?.message ?? "The chat could not be pinned.");
        }
      }));
      const failedKeys = results.flatMap((result, index) => (
        result.status === "rejected" ? [chats[index].key] : []
      ));
      if (failedKeys.length > 0) {
        setOptimisticPins((previous) => {
          const next = new Set(previous);
          failedKeys.forEach((key) => next.delete(key));
          return next;
        });
        toast.error(
          failedKeys.length === 1
            ? "A chat could not be pinned"
            : `${failedKeys.length} chats could not be pinned`,
        );
      }
      const pinnedCount = chats.length - failedKeys.length;
      if (pinnedCount > 0) {
        toast.success(pinnedCount === 1 ? "Chat pinned" : `${pinnedCount} chats pinned`);
      }
    } finally {
      refetch();
      setBusyKeys((previous) => {
        const next = new Set(previous);
        chatKeys.forEach((key) => next.delete(key));
        return next;
      });
    }
  }, [
    availableSessionsByKey,
    effectivePinnedKeys,
    gw,
    refetch,
  ]);

  const handlePin = (key: string) => {
    folders.setPinnedOrder([
      key,
      ...pinnedSessions.map((session) => session.key),
      ...folders.pinnedOrder,
    ]);
    void pinChats([key]);
  };

  const unpinChats = useCallback(async (sessionKeys: readonly string[]) => {
    const chatKeys = [...new Set(sessionKeys)].filter((key) => effectivePinnedKeys.has(key));
    if (chatKeys.length === 0) return;
    setBusyKeys((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticPins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.delete(key));
      return next;
    });
    setOptimisticUnpins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });

    try {
      const results = await Promise.allSettled(chatKeys.map(async (sessionKey) => {
        const response = await gw.request("session_index.unpin", { sessionKey });
        if (!response.ok) {
          throw new Error(response.error?.message ?? "The chat could not be unpinned.");
        }
      }));
      const failedKeys = results.flatMap((result, index) => (
        result.status === "rejected" ? [chatKeys[index]] : []
      ));
      if (failedKeys.length > 0) {
        setOptimisticUnpins((previous) => {
          const next = new Set(previous);
          failedKeys.forEach((key) => next.delete(key));
          return next;
        });
        toast.error(
          failedKeys.length === 1
            ? "A chat could not be unpinned"
            : `${failedKeys.length} chats could not be unpinned`,
        );
      }
    } finally {
      refetch();
      setBusyKeys((previous) => {
        const next = new Set(previous);
        chatKeys.forEach((key) => next.delete(key));
        return next;
      });
    }
  }, [effectivePinnedKeys, gw, refetch]);

  const handleUnpin = (key: string) => {
    void unpinChats([key]);
  };

  const handleHide = (key: string) => {
    setBusyKeys((previous) => new Set(previous).add(key));
    void gw.request("session_index.archive", { sessionKey: key }).then((response) => {
      if (!response.ok) {
        throw new Error(response.error?.message || "Could not hide chat");
      }
      toast.success("Chat hidden from the sidebar");
    }).catch((error: unknown) => {
      toast.error(errorMessage(error, "The chat could not be hidden."));
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    });
  };

  const selectedChats = useMemo<ChatTrashCandidate[]>(
    () => [...selectedKeys].flatMap((key) => {
      const session = availableSessionsByKey.get(key);
      if (!session) return [];
      return [{
        sessionKey: session.key,
        agentId: session.agentId,
        title: displayTitle(sessionTitle(session)),
      }];
    }),
    [availableSessionsByKey, selectedKeys],
  );
  const selectedFolderId = useMemo<string | null | undefined>(() => {
    const keys = [...selectedKeys];
    if (keys.length === 0) return undefined;
    const firstFolderId = folders.folderOf(keys[0]);
    return keys.every((key) => folders.folderOf(key) === firstFolderId)
      ? firstFolderId
      : undefined;
  }, [folders, selectedKeys]);
  const moveSelectionToFolder = useCallback((folderId: string | null) => {
    folders.assignChats(selectedKeys, folderId);
    clearSelection();
  }, [clearSelection, folders, selectedKeys]);
  const createFolderForSelection = useCallback((name: string): string | null => {
    const folderId = folders.createFolder(name, [...selectedKeys]);
    if (folderId) clearSelection();
    return folderId;
  }, [clearSelection, folders, selectedKeys]);

  const beginSelectionMode = useCallback(async (sessionKey: string) => {
    setBusyKeys((previous) => new Set(previous).add(sessionKey));
    try {
      const runningKeys = await refreshActiveSessionKeys();
      if ([...runningKeys].some((key) => key.toLowerCase() === sessionKey.toLowerCase())) {
        toast.info("This chat is running", {
          description: "Wait for it to finish before selecting it.",
        });
        return;
      }
      setPickingAgent(false);
      selectionAnchorRef.current = sessionKey;
      setSelectedKeys(new Set([sessionKey]));
      setSelectionMode(true);
    } catch (error) {
      toast.error(errorMessage(error, "Running chats could not be checked."));
    } finally {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(sessionKey);
        return next;
      });
    }
  }, [refreshActiveSessionKeys]);

  const verifiedSelectedChats = useCallback(async (): Promise<ChatTrashCandidate[]> => {
    const runningKeys = await refreshActiveSessionKeys();
    const runningLookup = new Set([...runningKeys].map((key) => key.toLowerCase()));
    const eligible = selectedChats.filter(
      (chat) => !runningLookup.has(chat.sessionKey.toLowerCase()),
    );
    if (eligible.length !== selectedChats.length) {
      const eligibleKeys = new Set(eligible.map((chat) => chat.sessionKey));
      setSelectedKeys(eligibleKeys);
      const skipped = selectedChats.length - eligible.length;
      toast.info(skipped === 1 ? "A running chat was left out" : `${skipped} running chats were left out`);
    }
    if (eligible.length === 0) {
      throw new Error("No idle chats are selected.");
    }
    return eligible;
  }, [refreshActiveSessionKeys, selectedChats]);

  const hideSelection = useCallback(async () => {
    setSelectionBusyAction("hide");
    try {
      const chats = await verifiedSelectedChats();
      const response = await gw.request("session_index.archiveMany", {
        sessionKeys: chats.map((chat) => chat.sessionKey),
      });
      if (!response.ok) {
        throw new Error(response.error?.message ?? "The selected chats could not be hidden.");
      }
      toast.success(chats.length === 1 ? "Chat hidden from the sidebar" : `${chats.length} chats hidden from the sidebar`);
      clearSelection();
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The selected chats could not be hidden."));
    } finally {
      setSelectionBusyAction(null);
    }
  }, [clearSelection, gw, refetch, verifiedSelectedChats]);

  const requestChatProjectMove = useCallback(async (
    sessionKeys: readonly string[],
    destinationId: string,
  ) => {
    const response = await gw.request("session_index.setProjects", {
      sessionKeys: [...sessionKeys],
      projectId: destinationId,
    });
    if (!response.ok) {
      throw new Error(response.error?.message ?? "The project move could not be completed.");
    }
  }, [gw]);

  const moveSelection = useCallback(async (destinationId: string) => {
    setSelectionBusyAction("move");
    try {
      const chats = await verifiedSelectedChats();
      await requestChatProjectMove(
        chats.map((chat) => chat.sessionKey),
        destinationId,
      );
      toast.success(chats.length === 1 ? "Chat moved to project" : `${chats.length} chats moved to project`);
      const movedKeys = chats.map((chat) => chat.sessionKey);
      removeRecentLocal(movedKeys);
      removeFolderLocal(movedKeys);
      clearSelection();
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The selected chats could not be moved."));
    } finally {
      setSelectionBusyAction(null);
    }
  }, [
    clearSelection,
    refetch,
    removeFolderLocal,
    removeRecentLocal,
    requestChatProjectMove,
    verifiedSelectedChats,
  ]);

  const moveChatToProject = useCallback(async (
    sessionKey: string,
    destinationId: string,
  ) => {
    setBusyKeys((previous) => new Set(previous).add(sessionKey));
    try {
      await requestChatProjectMove([sessionKey], destinationId);
      toast.success("Chat moved to project");
      removeRecentLocal([sessionKey]);
      removeFolderLocal([sessionKey]);
      refetch();
    } catch (error) {
      toast.error(errorMessage(error, "The chat could not be moved."));
    } finally {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(sessionKey);
        return next;
      });
    }
  }, [
    refetch,
    removeFolderLocal,
    removeRecentLocal,
    requestChatProjectMove,
  ]);

  const runDeleteSelection = useCallback(async (action: "trash" | "purge") => {
    setDeleteSelectionOpen(false);
    setSelectionBusyAction(action);
    deleteCancelRequestedRef.current = false;
    const successfulSelectedKeys = new Set<string>();
    try {
      const chats = await verifiedSelectedChats();
      const showProgress = chats.length > 2;
      if (showProgress) {
        setDeleteProgress({
          action,
          completed: 0,
          total: chats.length,
          currentTitle: "Checking linked chats",
          cancelRequested: false,
          preparing: true,
        });
      }
      const roots = await resolveChatTrashSelectionRoots(gw, chats);
      if (roots.length === 0) throw new Error("No deletable chat roots were found.");
      if (showProgress) {
        setDeleteProgress({
          action,
          completed: 0,
          total: roots.length,
          currentTitle: chatTitleOrDefault(roots[0]?.title),
          cancelRequested: false,
          preparing: false,
        });
      }

      const failures: TrashOperationFailure[] = [];
      let completed = 0;
      for (let index = 0; index < roots.length; index += 1) {
        if (deleteCancelRequestedRef.current) break;
        const root = roots[index]!;
        if (showProgress) {
          setDeleteProgress((previous) => previous
            ? {
                ...previous,
                currentTitle: chatTitleOrDefault(root.title),
                preparing: false,
              }
            : previous);
        }
        try {
          if (action === "trash") {
            await moveChatToTrash(gw, root.sessionKey);
          } else {
            await permanentlyDeleteChat(gw, root);
          }
          for (const key of root.selectedKeys) successfulSelectedKeys.add(key);
        } catch (error) {
          failures.push({
            title: chatTitleOrDefault(root.title),
            message: errorMessage(
              error,
              action === "trash"
                ? "The chat could not be moved to Trash."
                : "The chat could not be permanently deleted.",
            ),
          });
        } finally {
          completed = index + 1;
          if (showProgress) {
            setDeleteProgress((previous) => previous
              ? { ...previous, completed }
              : previous);
          }
        }
      }

      const cancelled = completed < roots.length;
      setSelectedKeys((previous) => {
        const next = new Set(previous);
        successfulSelectedKeys.forEach((key) => next.delete(key));
        return next;
      });
      refetch();

      if (activeKey && [...successfulSelectedKeys].some((key) => key.toLowerCase() === activeKey)) {
        const activeChat = chats.find((chat) => chat.sessionKey.toLowerCase() === activeKey);
        resetChat(activeChat?.agentId);
        navigate(activeChat?.agentId && activeChat.agentId !== "main" ? `/chat/${activeChat.agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }

      const actionLabel = action === "trash" ? "moved to Trash" : "permanently deleted";
      if (failures.length > 0) {
        showPersistentTrashError(
          `${failures.length} ${failures.length === 1 ? "chat" : "chats"} could not be ${actionLabel}`,
          describeTrashFailures(
            failures,
            successfulSelectedKeys.size > 0
              ? `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat was" : "chats were"} ${actionLabel}.`
              : undefined,
          ),
        );
      } else if (cancelled) {
        toast.info(action === "trash" ? "Move to Trash cancelled" : "Permanent deletion cancelled", {
          description: successfulSelectedKeys.size > 0
            ? `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat was" : "chats were"} ${actionLabel}.`
            : "No chats were changed.",
        });
      } else {
        toast.success(
          `${successfulSelectedKeys.size} selected ${successfulSelectedKeys.size === 1 ? "chat" : "chats"} ${actionLabel}`,
        );
        clearSelection();
      }
    } catch (error) {
      showPersistentTrashError(
        errorMessage(
          error,
          action === "trash"
            ? "The selected chats could not be moved to Trash."
            : "The selected chats could not be permanently deleted.",
        ),
      );
    } finally {
      deleteCancelRequestedRef.current = false;
      setDeleteProgress(null);
      setSelectionBusyAction(null);
    }
  }, [
    activeKey,
    clearSelection,
    gw,
    navigate,
    onNavigate,
    refetch,
    resetChat,
    verifiedSelectedChats,
  ]);

  const destinationProjects = useMemo(
    () => projects.filter((project) => project.id !== selectedProjectId),
    [projects, selectedProjectId],
  );
  const selectionActions = useMemo<RowAction[]>(() => {
    const noSelection = selectedKeys.size === 0;
    const busy = selectionBusyAction !== null;
    return [
      {
        key: "hide-selection",
        label: "Hide All",
        icon: Archive,
        disabled: noSelection || busy,
        onSelect: () => { void hideSelection(); },
      },
      {
        key: "move-folder-selection",
        label: "Move to folder…",
        icon: Folder,
        disabled: noSelection || busy,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu) => (
          <FolderPickerPanel
            folders={folders.folders}
            value={selectedFolderId}
            onChange={moveSelectionToFolder}
            onCreate={createFolderForSelection}
            onRequestClose={closeMenu}
          />
        ),
      },
      {
        key: "move-selection",
        label: "Move to project…",
        icon: FolderInput,
        disabled: noSelection || busy || !projectsEnabled || destinationProjects.length === 0,
        hint: projectsEnabled && destinationProjects.length === 0 ? "No destination" : undefined,
        submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
        submenuArrow: true,
        submenu: (closeMenu) => (
          <ProjectPickerPanel
            projects={destinationProjects}
            onChange={(projectId) => { void moveSelection(projectId); }}
            onRequestClose={closeMenu}
          />
        ),
      },
      {
        key: "delete-selection",
        label: "Delete selection…",
        icon: Trash2,
        destructive: true,
        separatorBefore: true,
        disabled: noSelection || busy,
        onSelect: () => setDeleteSelectionOpen(true),
      },
      {
        key: "cancel-selection",
        label: "Cancel selection",
        icon: X,
        separatorBefore: true,
        disabled: busy,
        onSelect: clearSelection,
      },
    ];
  }, [
    clearSelection,
    createFolderForSelection,
    destinationProjects,
    folders.folders,
    hideSelection,
    moveSelection,
    moveSelectionToFolder,
    projectsEnabled,
    selectedFolderId,
    selectedKeys.size,
    selectionBusyAction,
  ]);

  const [deleteTarget, setDeleteTarget] = useState<{
    key: string;
    title: string;
    sessionId?: string;
    agentId?: string;
  } | null>(null);

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const { key, agentId } = deleteTarget;
    setDeleteTarget(null);
    setBusyKeys((previous) => new Set(previous).add(key));
    void moveChatToTrash(gw, key).then(() => {
      toast.success("Chat moved to Trash");
      refetch();
      if (key.toLowerCase() === activeKey) {
        resetChat(agentId);
        navigate(agentId && agentId !== "main" ? `/chat/${agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }
    }).catch((error: unknown) => {
      showPersistentTrashError(
        errorMessage(error, "The chat could not be moved to Trash."),
      );
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    });
  };

  const confirmPermanentDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyKeys((previous) => new Set(previous).add(target.key));
    void permanentlyDeleteChat(gw, {
      sessionKey: target.key,
      sessionId: target.sessionId,
    }).then(() => {
      toast.success("Chat permanently deleted");
      refetch();
      if (target.key.toLowerCase() === activeKey) {
        resetChat(target.agentId);
        navigate(target.agentId && target.agentId !== "main" ? `/chat/${target.agentId}` : "/chat", { replace: true });
        onNavigate?.();
      }
    }).catch((error: unknown) => {
      showPersistentTrashError(
        errorMessage(error, "The chat could not be permanently deleted."),
      );
    }).finally(() => {
      setBusyKeys((previous) => {
        const next = new Set(previous);
        next.delete(target.key);
        return next;
      });
    });
  };

  const handleFork = (key: string) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    void forkSession(key).then((result) => {
      refetch();
      void continueSession(result.sessionKey);
      navigate(`/chat/${result.sessionKey.split(":").join("/")}`, { replace: true });
      onNavigate?.();
    }).finally(() => {
      setBusyKeys((prev) => { const next = new Set(prev); next.delete(key); return next; });
    });
  };

  // Inline rename. The controller owns the menu-close focus-race guard, so a
  // rename opened from the row menu can no longer be blurred shut before the
  // first keystroke lands (it used to commit the unchanged title immediately).
  const rename = useInlineRename<string>((key, title) => {
    void gw.request("sessions.title.set", { sessionKey: key, title }).then(() => refetch());
  });

  const onMenuAction = (action: SessionMenuAction, key: string, isPinned: boolean, title: string) => {
    switch (action) {
      case "select": void beginSelectionMode(key); break;
      case "pin": handlePin(key); break;
      case "unpin": handleUnpin(key); break;
      case "rename": rename.begin(key, title); break;
      case "fork": handleFork(key); break;
      case "hide": handleHide(key); break;
      case "delete": {
        const session = sessions.find((row) => row.key === key) ?? pinned.find((row) => row.key === key);
        setDeleteTarget({
          key,
          title,
          sessionId: session?.sessionId,
          agentId: session?.agentId,
        });
        break;
      }
    }
  };

  // Sticky-header push fade. When the next day group's header pushes the
  // current stuck one up past the container top, the outgoing header's text
  // stays visible sliding over the top strip of the list -- an ugly artefact.
  // Fade the header's CHILDREN out in proportion to how far it's been pushed
  // (via a CSS var read by the `[&>*]:opacity-...` class on each header) while
  // keeping the header's own opaque bg-sidebar, so the outgoing strip reads as
  // blank space sliding under a cover. The bg must stay: the Pinned header is a
  // direct child of the scroll content so it sticks for the whole scroll and
  // sits beneath every later header -- a transparent outgoing strip would let
  // it peek through mid-swap. Direct style writes (no re-render), paint-only.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const updateHeaderPushFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stickyTop = el.getBoundingClientRect().top + (selectionMode ? 44 : 0);
    el.querySelectorAll<HTMLElement>("[data-push-header]").forEach((h) => {
      const r = h.getBoundingClientRect();
      const push = stickyTop - r.top; // >0 once the header is being pushed out
      const fade = push <= 0 ? 1 : Math.max(0, 1 - push / Math.max(1, r.height * 0.6));
      h.style.setProperty("--push-fade", String(fade));
      // A pushed header's (invisible) button shouldn't swallow clicks.
      h.style.pointerEvents = fade < 1 ? "none" : "";
    });
  }, [selectionMode]);
  // Re-evaluate when the list content changes (headers move without a scroll).
  useEffect(() => {
    updateHeaderPushFade();
  }, [
    updateHeaderPushFade,
    groups,
    visibleFolderSessions,
    visiblePins,
    folders.foldersHidden,
    pickingAgent,
    selectionMode,
  ]);

  if (initialLoading) {
    // Keep the nav (topContent) visible while the first chat fetch is in
    // flight -- only the list area below it stays blank.
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-none">{topContent}</div>
      </div>
    );
  }

  const agentSwitcher = (
    <button
      type="button"
      data-sidebar-navigation-row
      disabled={!agentsReady || selectionMode}
      onClick={() => {
        // Opening the picker collapses any open nav menu section (the pulse
        // handles the reverse: a nav toggle collapses this picker).
        if (!pickingAgent) onPickerActivity?.();
        setPickingAgent(!pickingAgent);
      }}
      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-l-full text-sm font-normal transition-colors disabled:cursor-wait disabled:opacity-60 ${pickingAgent ? "bg-sidebar-accent" : "hover:bg-sidebar-accent"}`}
      title={selectionMode ? "Cancel selection before switching agents" : `Agent: ${scopeLabel} — tap to switch`}
      aria-label={`Switch agent (current: ${scopeLabel})`}
    >
      {filterAgent ? (
        <img src={getAgentAvatarUrl(filterAgent)} onError={handleAvatarError(filterAgent)} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" draggable={false} />
      ) : (
        <Users className="w-5 h-5 shrink-0 text-brand-icon" strokeWidth={2} />
      )}
      <span className="flex-1 text-left truncate text-sidebar-foreground">{scopeLabel}</span>
      <ChevronRight className={`w-4 h-4 shrink-0 text-muted-foreground transition-transform ${pickingAgent ? "rotate-90" : ""}`} />
    </button>
  );

  const unreadToggle = (
    <button
      type="button"
      data-sidebar-touch-target
      aria-pressed={unreadOnly}
      onClick={() => setUnreadOnly((value) => !value)}
      className={`flex items-center gap-0.5 text-[11px] font-normal whitespace-nowrap transition-colors ${unreadOnly ? "text-foreground" : "text-muted-foreground/50 hover:text-foreground"}`}
      title={unreadOnly ? "Show all non-pinned chats" : "Show unread non-pinned chats only"}
    >
      {unreadOnly ? "Unread only" : "All"}
      <ChevronDown className="w-3 h-3" aria-hidden="true" />
    </button>
  );

  const folderActionFor = (session: TaggedSessionRow): RowAction => {
    const currentFolderId = folders.folderOf(session.key);
    return {
      key: "folder-picker",
      label: "Move to folder…",
      icon: Folder,
      separatorBefore: true,
      submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
      submenuArrow: true,
      submenu: (closeMenu) => (
        <FolderPickerPanel
          folders={folders.folders}
          value={currentFolderId}
          onChange={(folderId) => folders.assignChat(session.key, folderId)}
          onCreate={(name) => folders.createFolder(name, session.key)}
          onRequestClose={closeMenu}
        />
      ),
    };
  };
  const projectActionFor = (
    session: TaggedSessionRow,
    isRunning: boolean,
  ): RowAction => ({
    key: "project-picker",
    label: "Move to project…",
    icon: FolderInput,
    disabled: isRunning || !projectsEnabled || destinationProjects.length === 0,
    hint: isRunning
      ? "Running"
      : projectsEnabled && destinationProjects.length === 0
        ? "No destination"
        : undefined,
    submenuClassName: "z-[70] w-72 max-w-[calc(100vw-1rem)] p-0",
    submenuArrow: true,
    submenu: (closeMenu) => (
      <ProjectPickerPanel
        projects={destinationProjects}
        onChange={(projectId) => {
          void moveChatToProject(session.key, projectId);
        }}
        onRequestClose={closeMenu}
      />
    ),
  });
  const movePinnedChat = (
    sessionKey: string,
    targetKey: string,
    position: "before" | "after",
  ) => {
    folders.setPinnedOrder(moveKeysAroundTarget(
      folders.pinnedOrder,
      pinnedSessions.map((session) => session.key),
      [sessionKey],
      targetKey,
      position,
    ));
  };
  const pinnedPositionActions = (sessionKey: string): RowAction[] => {
    const index = pinnedSessions.findIndex((session) => session.key === sessionKey);
    return [
      {
        key: "move-pinned-up",
        label: "Move up",
        icon: ArrowUp,
        separatorBefore: true,
        disabled: index <= 0,
        onSelect: () => movePinnedChat(
          sessionKey,
          pinnedSessions[index - 1].key,
          "before",
        ),
      },
      {
        key: "move-pinned-down",
        label: "Move down",
        icon: ArrowDown,
        disabled: index < 0 || index >= pinnedSessions.length - 1,
        onSelect: () => movePinnedChat(
          sessionKey,
          pinnedSessions[index + 1].key,
          "after",
        ),
      },
    ];
  };
  const canDragChat = (sessionKey: string, isSelected: boolean) => (
    !busyKeys.has(sessionKey)
    && selectionBusyAction === null
    && (!selectionMode || isSelected)
  );
  const beginChatDrag = (
    event: ReactDragEvent<HTMLElement>,
    sessionKey: string,
    title: string,
    isSelected: boolean,
  ) => {
    const chatKeys = selectionMode ? [...selectedKeys] : [sessionKey];
    if (!canDragChat(sessionKey, isSelected) || chatKeys.length === 0) {
      event.preventDefault();
      return;
    }
    setDraggedChatKeys(chatKeys);
    setPinnedDropTarget(null);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(
      "application/x-easy-sidebar-chat",
      JSON.stringify(chatKeys),
    );
    event.dataTransfer.setData(
      "text/plain",
      chatKeys.length === 1 ? title : `${chatKeys.length} selected chats`,
    );
  };
  const draggedUnpinnedChatKeys = draggedChatKeys.filter(
    (chatKey) => !effectivePinnedKeys.has(chatKey),
  );

  // One chat row, shared by the day groups and by the folder tree. `padLeft`
  // indents a row nested inside a folder; day-group rows pass nothing.
  const renderChatRow = (s: TaggedSessionRow, padLeft = 0): ReactNode => {
    const raw = sessionTitle(s);
    const title = displayTitle(raw);
    const isPinned = effectivePinnedKeys.has(s.key);
    const isActive = s.key.toLowerCase() === activeKey;
    const isUnread = s.unread && !isActive;
    const unreadCount = s.unreadAgentCount;
    const protectedSession = isEngramSession(s.key, s.agentId);
    const isRunning = activeKeyLookup.has(s.key.toLowerCase());
    const isSelected = selectedKeys.has(s.key);
    const selectionDisabled = protectedSession || isRunning;
    if (rename.editingKey === s.key) {
      return (
        <div key={s.key} className="px-3 py-1.5" style={padLeft ? { paddingLeft: padLeft } : undefined}>
          <input
            ref={rename.inputRef}
            value={rename.value}
            onChange={(e) => rename.setValue(e.target.value)}
            onKeyDown={rename.onKeyDown}
            onBlur={rename.onBlur}
            autoFocus
            className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
          />
        </div>
      );
    }
    const actions = protectedSession
      ? []
      : sessionRowActions(
          isPinned,
          (a) => onMenuAction(a, s.key, isPinned, title),
          [folderActionFor(s), projectActionFor(s, isRunning)],
        );
    const contextActions = selectionMode
      ? (isSelected ? selectionActions : [])
      : actions;
    return (
      <RowActionsContextMenu
        key={s.key}
        items={busyKeys.has(s.key) ? [] : contextActions}
        arrow={selectionMode && isSelected}
        contentClassName="w-52"
        onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
      >
      <div
        data-sidebar-navigation-row
        data-sidebar-navigation-current={!selectionMode && isActive ? "true" : undefined}
        data-sidebar-chat-unread={isUnread ? "true" : "false"}
        draggable={canDragChat(s.key, isSelected)}
        onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
        onDragEnd={() => setDraggedChatKeys([])}
        className={`group relative flex items-stretch rounded-l-full ${
          selectionMode
            ? selectionDisabled
              ? "opacity-45"
              : isSelected
                ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                : "hover:bg-sidebar-accent"
            : isActive
              ? "bg-sidebar-primary"
              : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
        } ${draggedChatKeys.includes(s.key) ? "select-none opacity-70" : ""}`}
        style={padLeft ? { paddingLeft: padLeft } : undefined}
      >
        <SidebarChatSelectButton
          title={title}
          selectionMode={selectionMode}
          selected={isSelected}
          disabled={selectionDisabled}
          active={isActive}
          icon={(
            <MessageSquare
              data-sidebar-chat-leading-icon
              className={`h-4 w-4 ${
                isActive || isUnread ? "fill-current" : "fill-transparent"
              }`}
              strokeWidth={2}
              aria-hidden="true"
            />
          )}
          onBeginSelection={() => { void beginSelectionMode(s.key); }}
          onSelectionClick={(event) => clickSelection(event, s.key)}
          onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
          onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
        />
        <button
          type="button"
          disabled={selectionMode && selectionDisabled}
          onClick={(event) => selectionMode
            ? clickSelection(event, s.key)
            : openSession(s.key, event.currentTarget)}
          onPointerDown={(event) => {
            if (selectionMode) beginSelectionDrag(event, s.key, isSelected);
            else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
          }}
          onPointerEnter={(event) => {
            if (selectionMode) continueSelectionDrag(event, s.key);
          }}
          className={`min-w-0 flex-1 py-1.5 pl-2.5 pr-2.5 text-left text-sm font-normal flex items-center ${
            selectionMode
              ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
              : isActive
                ? "text-sidebar-primary-foreground"
                : "text-sidebar-foreground"
          }`}
          title={selectionMode && isRunning ? `${title} — running` : title}
          aria-current={!selectionMode && isActive ? "page" : undefined}
          aria-pressed={selectionMode ? isSelected : undefined}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              {isPinned && <Pin className={`w-3 h-3 shrink-0 ${isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}`} />}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <UnreadCountBadge count={isUnread ? unreadCount : 0} />
            </div>
          </div>
        </button>
        {busyKeys.has(s.key) ? (
          <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
            <Loader2 className="w-3 h-3 animate-spin" />
          </span>
        ) : !selectionMode ? (
          <RowActionsDropdown
            items={actions}
            modal={false}
            side="right"
            align="end"
            arrow
            contentClassName="w-52"
            trigger={
              <button
                data-sidebar-chat-action
                data-sidebar-touch-target
                type="button"
                aria-label={`${title} chat actions`}
                onClick={(e) => e.stopPropagation()}
                className={`absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-white/20 [&[data-state=open]>span]:bg-white/20" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"}`}
              >
                <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
              </button>
            }
          />
        ) : null}
      </div>
      </RowActionsContextMenu>
    );
  };

  return (
    <div data-sidebar-chat-list className="relative flex-1 min-h-0 flex flex-col">
      {/* ONE scroller for the whole sidebar body: the nav (passed in as
          topContent), the agent-scope row, and the chat list scroll
          together, so every row shares the same right edge. The native
          scrollbar is hidden (scrollbar-none) so it reserves no horizontal
          space; the floating OverlayScrollbar fades in while scrolling
          (and is draggable) in its place. */}
      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain scrollbar-none"
        onScroll={(e) => {
          updateHeaderPushFade();
          const el = e.currentTarget;
          if (
            hasMore
            && !loading
            && !loadingMore
            && el.scrollHeight - el.scrollTop - el.clientHeight < 280
          ) {
            loadMore();
          }
        }}
      >
      {topContent}
      <div className="pl-3 mb-1">{agentSwitcher}</div>
      {selectionMode && (
        <SidebarChatSelectionControls
          selectedCount={selectedKeys.size}
          busyAction={selectionBusyAction}
          projectsEnabled={projectsEnabled}
          destinationProjects={destinationProjects}
          folders={folders.folders}
          selectedFolderId={selectedFolderId}
          deleteSelectionOpen={deleteSelectionOpen}
          deleteProgress={deleteProgress}
          onHide={() => { void hideSelection(); }}
          onMoveToFolder={moveSelectionToFolder}
          onCreateFolder={createFolderForSelection}
          onMoveToProject={(projectId) => { void moveSelection(projectId); }}
          onDeleteSelectionOpenChange={setDeleteSelectionOpen}
          onConfirmDelete={(action) => { void runDeleteSelection(action); }}
          onCancelSelection={clearSelection}
          onCancelDeleteProgress={() => {
            deleteCancelRequestedRef.current = true;
            setDeleteProgress((previous) => previous
              ? { ...previous, cancelRequested: true }
              : previous);
          }}
        />
      )}
      <div className="pl-2">
      {pickingAgent ? (
        // The CURRENT selection is omitted from this list -- the trigger row
        // above already shows it, so listing it again is a dead choice.
        <div className="space-y-0.5">
          {projectSelectedAgentId && (
            <button
              type="button"
              onClick={() => pickAgent(null)}
              className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-l-full hover:bg-sidebar-accent transition-colors min-h-[44px]"
            >
              <span className="w-6 h-6 rounded-full flex items-center justify-center shrink-0">
                <Users className="w-4 h-4 text-brand-icon" strokeWidth={2} />
              </span>
              <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">All agents</span>
            </button>
          )}
          {rankedAgents.filter((a) => a.id !== projectSelectedAgentId).map((a) => {
            const name = a.name || a.identity?.name || a.id;
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => pickAgent(a.id)}
                className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-l-full hover:bg-sidebar-accent transition-colors min-h-[44px]"
                title={name}
              >
                <img src={getAgentAvatarUrl(a)} onError={handleAvatarError(a)} alt="" className="w-6 h-6 rounded-full object-cover shrink-0" draggable={false} />
                <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">{name}</span>
              </button>
            );
          })}
        </div>
      ) : (
      <>
      {/* Pinned section */}
      {(pinnedSessions.length > 0 || draggedUnpinnedChatKeys.length > 0) && (
        <SidebarChatDropZone
          draggedChatKeys={draggedUnpinnedChatKeys}
          disabled={selectionBusyAction !== null}
          contents
          onDropChats={(chatKeys) => {
            folders.setPinnedOrder([
              ...chatKeys,
              ...pinnedSessions.map((session) => session.key),
              ...folders.pinnedOrder,
            ]);
            void pinChats(chatKeys);
            setDraggedChatKeys([]);
            setPinnedDropTarget(null);
            if (selectionMode) clearSelection();
          }}
        >
          <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
            <button
              type="button"
              data-sidebar-touch-target
              onClick={() => {
                navigate("/search?scope=sessions&pinned=1");
                onNavigate?.();
              }}
              className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
            >
              {filterAgentName ? (
                <>Pinned <span className="ml-0.5 rounded border border-primary/40 px-1 py-px leading-none text-primary">{filterAgentName}</span></>
              ) : "Pinned"}
            </button>
            <div className="h-px flex-1 bg-sidebar-border" />
            <button
              type="button"
              data-sidebar-touch-target
              aria-expanded={folders.pinnedMode !== "minimized"}
              onClick={() => folders.setPinnedMode(nextPinnedMode)}
              title={nextPinnedMode === "expanded"
                ? "Show all pinned chats"
                : nextPinnedMode === "minimized"
                  ? "Hide pinned chats"
                  : "Show pinned chats"}
              className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
            >
              {pinnedModeLabel}
              {nextPinnedMode === "minimized"
                ? <ChevronUp className="w-3 h-3" aria-hidden="true" />
                : <ChevronDown className="w-3 h-3" aria-hidden="true" />}
            </button>
          </div>
          {pinnedSessions.length > 0 ? (
            <div className="space-y-0.5">
            {visiblePins.map((s) => {
              const title = displayTitle(sessionTitle(s));
              const isActive = s.key.toLowerCase() === activeKey;
              const isUnread = s.unread && !isActive;
              const unreadCount = s.unreadAgentCount;
              const protectedSession = isEngramSession(s.key, s.agentId);
              const isRunning = activeKeyLookup.has(s.key.toLowerCase());
              const isSelected = selectedKeys.has(s.key);
              const selectionDisabled = protectedSession || isRunning;
              const pinnedOrderPosition = pinnedDropTarget?.key === s.key
                ? pinnedDropTarget.position
                : null;
              if (rename.editingKey === s.key) {
                return (
                  <div key={s.key} className="px-3 py-1.5">
                    <input
                      ref={rename.inputRef}
                      value={rename.value}
                      onChange={(e) => rename.setValue(e.target.value)}
                      onKeyDown={rename.onKeyDown}
                      onBlur={rename.onBlur}
                      autoFocus
                      className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
                    />
                  </div>
                );
              }
              const actions = protectedSession
                ? []
                : sessionRowActions(
                    true,
                    (a) => onMenuAction(a, s.key, true, title),
                    [
                      ...pinnedPositionActions(s.key),
                      folderActionFor(s),
                      projectActionFor(s, isRunning),
                    ],
                  );
              const contextActions = selectionMode
                ? (isSelected ? selectionActions : [])
                : actions;
              return (
                <RowActionsContextMenu
                  key={s.key}
                  items={busyKeys.has(s.key) ? [] : contextActions}
                  arrow={selectionMode && isSelected}
                  contentClassName="w-52"
                  onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
                >
                <div
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={!selectionMode && isActive ? "true" : undefined}
                  data-sidebar-chat-unread={isUnread ? "true" : "false"}
                  draggable={canDragChat(s.key, isSelected)}
                  onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
                  onDragOver={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    event.dataTransfer.dropEffect = "move";
                    setPinnedDropTarget({ key: s.key, position });
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setPinnedDropTarget((current) => current?.key === s.key ? null : current);
                  }}
                  onDrop={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    folders.setPinnedOrder(moveKeysAroundTarget(
                      folders.pinnedOrder,
                      pinnedSessions.map((session) => session.key),
                      draggedChatKeys,
                      s.key,
                      position,
                    ));
                    void pinChats(draggedChatKeys);
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                    if (selectionMode) clearSelection();
                  }}
                  onDragEnd={() => {
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                  }}
                  data-pinned-order-target={pinnedOrderPosition ?? undefined}
                  className={`group relative flex items-stretch rounded-l-full ${
                  selectionMode
                    ? selectionDisabled
                      ? "opacity-45"
                      : isSelected
                        ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                        : "hover:bg-sidebar-accent"
                    : isActive
                      ? "bg-sidebar-primary"
                      : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
                } ${draggedChatKeys.includes(s.key) ? "select-none opacity-70" : ""}`}
                >
                  {pinnedOrderPosition ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-primary ${
                        pinnedOrderPosition === "before" ? "top-0" : "bottom-0"
                      }`}
                    />
                  ) : null}
                  <SidebarChatSelectButton
                    title={title}
                    selectionMode={selectionMode}
                    selected={isSelected}
                    disabled={selectionDisabled}
                    active={isActive}
                    icon={(
                      <Pin
                        data-sidebar-chat-leading-icon
                        className={`h-4 w-4 ${
                          isActive || isUnread ? "fill-current" : "fill-transparent"
                        }`}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    )}
                    onBeginSelection={() => { void beginSelectionMode(s.key); }}
                    onSelectionClick={(event) => clickSelection(event, s.key)}
                    onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
                    onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
                  />
                  <button
                    type="button"
                    disabled={selectionMode && selectionDisabled}
                    onClick={(event) => selectionMode
                      ? clickSelection(event, s.key)
                      : openSession(s.key, event.currentTarget)}
                    onPointerDown={(event) => {
                      if (selectionMode) beginSelectionDrag(event, s.key, isSelected);
                      else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
                    }}
                    onPointerEnter={(event) => {
                      if (selectionMode) continueSelectionDrag(event, s.key);
                    }}
                    className={`min-w-0 flex-1 py-1.5 pl-2.5 pr-2.5 text-left text-sm font-normal flex items-center ${
                      selectionMode
                        ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
                        : isActive
                          ? "text-sidebar-primary-foreground"
                          : "text-sidebar-foreground"
                    }`}
                    title={selectionMode && isRunning ? `${title} — running` : title}
                    aria-current={!selectionMode && isActive ? "page" : undefined}
                    aria-pressed={selectionMode ? isSelected : undefined}
                  >
                    <span className="truncate flex-1">{title}</span>
                    <UnreadCountBadge count={isUnread ? unreadCount : 0} />
                  </button>
                  {busyKeys.has(s.key) ? (
                    <span className={`absolute right-2 top-1/2 -translate-y-1/2 p-1 ${isActive ? "text-sidebar-primary-foreground/80" : "text-muted-foreground"}`}>
                      <Loader2 className="w-3 h-3 animate-spin" />
                    </span>
                  ) : !selectionMode ? (
                    <RowActionsDropdown
                      items={actions}
                      modal={false}
                      side="right"
                      align="end"
                      arrow
                      contentClassName="w-52"
                      trigger={
                        <button
                          data-sidebar-chat-action
                          data-sidebar-touch-target
                          type="button"
                          aria-label={`${title} chat actions`}
                          onClick={(e) => e.stopPropagation()}
                          className={`absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-white/20 [&[data-state=open]>span]:bg-white/20" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"}`}
                        >
                          <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
                        </button>
                      }
                    />
                  ) : null}
                </div>
                </RowActionsContextMenu>
              );
            })}
            </div>
          ) : null}
        </SidebarChatDropZone>
      )}
      {/* Foldered chats stay visible in selection mode. Management controls do
          not, so the list cannot change underneath a range selection. */}
      {folders.folders.length > 0 ? (
        <>
          <RowActionsContextMenu
            items={selectionMode ? [] : [{
              key: "new-folder",
              label: "New folder",
              icon: Folder,
              onSelect: beginNewFolder,
            }]}
          >
            <div
              data-push-header
              className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}
            >
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground whitespace-nowrap hover:text-foreground transition-colors"
              >
                Folders
              </button>
              <div className="h-px flex-1 bg-sidebar-border" aria-hidden="true" />
              <button
                type="button"
                data-sidebar-touch-target
                aria-expanded={!folders.foldersHidden}
                onClick={() => folders.setFoldersHidden(!folders.foldersHidden)}
                title={folders.foldersHidden ? "Show folders" : "Hide folders"}
                className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
              >
                {folders.foldersHidden ? "Hidden" : "All"}
                {folders.foldersHidden
                  ? <ChevronDown className="w-3 h-3" aria-hidden="true" />
                  : <ChevronUp className="w-3 h-3" aria-hidden="true" />}
              </button>
            </div>
          </RowActionsContextMenu>
          {!folders.foldersHidden ? (
            <FolderTree
              ref={folderTreeRef}
              folders={folders}
              rowsByFolder={rowsByFolder}
              renderChatRow={renderChatRow}
              folderStats={folderStats}
              folderPages={folderPageStatus}
              onFolderVisible={ensureFolder}
              onLoadMore={loadMoreFolder}
              renderUnreadBadge={(count) => <UnreadCountBadge count={count} />}
              draggedChatKeys={draggedChatKeys}
              activeFolderId={activeFolderId}
              onDropChats={(chatKeys, folderId) => {
                folders.assignChats(chatKeys, folderId);
                void unpinChats(chatKeys);
                setDraggedChatKeys([]);
                if (selectionMode) clearSelection();
              }}
              managementDisabled={selectionMode}
            />
          ) : null}
        </>
      ) : null}
      {/* Recent chats grouped by day. While a cold scope's first fetch is in
          flight the list is legitimately empty -- keep the area blank rather
          than flashing "No chats yet" before the rows land. */}
      <SidebarChatDropZone
        draggedChatKeys={draggedChatKeys.filter(
          (chatKey) => (
            folders.folderOf(chatKey) !== null
            || effectivePinnedKeys.has(chatKey)
          ),
        )}
        disabled={selectionBusyAction !== null}
        onDropChats={(chatKeys) => {
          folders.assignChats(chatKeys, null);
          void unpinChats(chatKeys);
          setDraggedChatKeys([]);
          if (selectionMode) clearSelection();
        }}
      >
        {groups.length === 0 ? (
          <>
            <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
              <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap">Recent</span>
              <div className="h-px flex-1 bg-sidebar-border" />
              {unreadToggle}
            </div>
            {loading ? <div className="flex-1" /> : <div className="px-3 py-4 text-[13px] text-muted-foreground">{unreadOnly ? "No unread chats" : "No chats yet"}</div>}
          </>
        ) : (
          groups.map((group, gi) => (
            <div key={group.label}>
              <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
                <button
                  type="button"
                  data-sidebar-touch-target
                  onClick={() => {
                    navigate("/search?scope=sessions");
                    onNavigate?.();
                  }}
                  className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
                >
                  {group.label}
                </button>
                <div className="h-px flex-1 bg-sidebar-border" />
                {gi === 0 && unreadToggle}
              </div>
              <div className="space-y-0.5">
                {group.sessions.map((s) => renderChatRow(s))}
              </div>
            </div>
          ))
        )}
      </SidebarChatDropZone>
      {loadingMore ? (
        <div className="flex h-7 items-center justify-center text-muted-foreground" aria-live="polite">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Loading more chats</span>
        </div>
      ) : null}
      {/* Search all chats link */}
      <button
        onClick={() => {
          navigate("/search?scope=sessions");
          onNavigate?.();
        }}
        className="flex min-h-[44px] items-center gap-2 px-3 py-1.5 rounded-lg text-[12px] text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-colors w-full"
      >
        <Search className="w-3.5 h-3.5 shrink-0" />
        <span>Search all chats</span>
      </button>
      </>
      )}
      </div>
      </div>

      <OverlayScrollbar scrollRef={scrollRef} />

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat?</AlertDialogTitle>
            <AlertDialogDescription>
              Move "{deleteTarget?.title}" and every linked child chat to Trash so they can be restored later, or delete the complete chat tree permanently.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmPermanentDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete permanently
            </AlertDialogAction>
            <AlertDialogAction
              onClick={confirmDelete}
            >
              Move to Trash
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </div>
  );
}

type NavGroup = NavItem & {
  children?: NavItem[];
  hideInDrawer?: boolean;
};

const navItems: NavGroup[] = [
  { to: "/", label: "New chat", icon: MessageSquare, hideInDrawer: true },
  { to: "/dashboard", label: "Dashboard", icon: Home, hideInDrawer: true },
  { to: "/agents", label: "Agents", icon: MessageCircle },
  {
    to: "/automations",
    label: "Automations",
    icon: Zap,
    children: [
      { to: "/automations", label: "Active", icon: Activity },
      { to: "/manage/flows", label: "Flows", icon: Workflow },
      { to: "/jobs", label: "Jobs", icon: Briefcase },
      { to: "/cron", label: "Scheduled", icon: Clock },
    ],
  },
];

// eslint-disable-next-line react-refresh/only-export-components
export function sidebarNavItemsForPresentation(
  presentation: "desktop" | "drawer",
): readonly NavGroup[] {
  return presentation === "drawer"
    ? navItems.filter((item) => !item.hideInDrawer)
    : navItems;
}

const AUTOMATIONS_PATHS = ["/automations", "/manage/flows", "/jobs", "/cron"] as const;

const manageNavItems: NavItem[] = [
  { to: PROJECT_ROUTE, label: "Project", icon: FolderOpen },
  { to: "/manage/memories", label: "Memories", icon: Brain },
  { to: "/workspaces", label: "Workspaces", icon: HardDrive },
  { to: "/manage/contacts", label: "Contacts", icon: Contact },
];

// System is a sub-section nested INSIDE Manage (above Advanced), gathering the
// live-operations and platform surfaces: active agents, alerts, integrations,
// skills, usage, and infrastructure.
const systemNavItems: NavItem[] = [
  { to: "/manage/active-agents/by-project", label: "Active agents", icon: Bot },
  { to: "/manage/alerts", label: "Alerts", icon: Bell },
  { to: "/manage/webhooks", label: "Webhooks", icon: Webhook },
  { to: "/manage/messaging", label: "Communications", icon: PlugZap },
  { to: "/manage/vault", label: "Vault", icon: FileKey2 },
  { to: "/skills", label: "Skills", icon: Sparkles },
  { to: "/usage", label: "Usage", icon: BarChart3 },
  { to: "/manage/system", label: "Resources", icon: Cpu },
  { to: "/manage/engram", label: "Engram", icon: MoonStar },
  { to: "/activity", label: "Messages", icon: MessageSquare },
  { to: "/devices", label: "Devices", icon: MonitorSmartphone },
  { to: "/backups", label: "Backups", icon: Archive },
];

const devNavItems: NavItem[] = [
  { to: "/debug/logs", label: "System Logs", icon: FileText },
  { to: "/voice", label: "Voice", icon: Phone },
];

// Always-on items under the Advanced menu (not gated by dev-mode); the dev and
// development arrays below append to it when their gates are on.
const advancedNavItems: NavItem[] = [
  { to: "/manage/fold", label: "Fold", icon: Brain },
  { to: "/manage/endpoints", label: "LLM Endpoints", icon: KeyRound },
];

// Items shown under the Development menu (gated by VITE_ENABLE_DEVELOPMENT
// at build time AND the per-user toggle in Settings > Site).
const developmentNavItems: NavItem[] = [
  { to: "/manage/observe", label: "Observe", icon: Activity },
];

interface SidebarMenuState {
  openMenu: string | null;
  systemSubOpen: boolean;
  advancedSubOpen: boolean;
}

const sidebarPathMatches = (pathname: string, route: string) =>
  pathname === route || pathname.startsWith(route + "/");

/** Accordion state implied by the current route before any manual toggles. */
// eslint-disable-next-line react-refresh/only-export-components
export function sidebarMenuStateForPath(
  pathname: string,
  visibleAdvancedItems: readonly { to: string }[] = [
    ...advancedNavItems,
    ...devNavItems,
    ...developmentNavItems,
  ],
): SidebarMenuState {
  if (AUTOMATIONS_PATHS.some((route) => sidebarPathMatches(pathname, route))) {
    return { openMenu: "/automations", systemSubOpen: false, advancedSubOpen: false };
  }
  if (visibleAdvancedItems.some((item) => sidebarPathMatches(pathname, item.to))) {
    return { openMenu: "manage", systemSubOpen: false, advancedSubOpen: true };
  }
  if (systemNavItems.some((item) => sidebarPathMatches(pathname, item.to))) {
    return { openMenu: "manage", systemSubOpen: true, advancedSubOpen: false };
  }
  if (manageNavItems.some((item) => sidebarPathMatches(pathname, item.to))) {
    return { openMenu: "manage", systemSubOpen: false, advancedSubOpen: false };
  }
  return { openMenu: null, systemSubOpen: false, advancedSubOpen: false };
}

const OPEN_MENU_KEY = "aa:openMenu";
function AccountMenuContent({
  side,
  align,
  onSettings,
  onHelp,
  onLogout,
}: {
  side: "top" | "right";
  align: "start" | "end";
  onSettings: () => void;
  onHelp?: () => void;
  onLogout: () => void | Promise<void>;
}) {
  const helpUrl = useHelpUrl();
  return (
    <DropdownMenuContent align={align} side={side} className="min-w-[220px]">
      <DropdownMenuItem onClick={onSettings}>
        <Settings className="w-4 h-4 mr-2" strokeWidth={2} />
        Settings
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => {
          openHelp(helpUrl);
          onHelp?.();
        }}
      >
        <HelpCircle className="w-4 h-4 mr-2" strokeWidth={2} />
        Help
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() => { void onLogout(); }}
        className="text-destructive focus:text-destructive"
      >
        <LogOut className="w-4 h-4 mr-2" strokeWidth={2} />
        Log out
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

export interface SidebarProps {
  presentation?: "desktop" | "drawer";
  onNavigate?: () => void;
}

export default function Sidebar({
  presentation = "desktop",
  onNavigate,
}: SidebarProps = {}) {
  const drawer = presentation === "drawer";
  const {
    overrideHidden,
    previewActive,
    requestHide,
    sidebarWidth,
    setSidebarWidth,
  } = useSidebarCollapse();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    collapsed: desktopCollapsed,
    setCollapsed: setDesktopCollapsed,
    revealOnSidebarInteraction,
    shouldDeferNavigation,
    runAfterSidebarReveal,
    finishSidebarReveal,
  } = useSidebarRailState(location.pathname);
  // The phone drawer is the expanded desktop sidebar, not the route-aware
  // collapsed rail. Keep the persisted desktop rail state untouched while the
  // drawer is open on Settings and job-detail pages.
  const collapsed = drawer ? false : desktopCollapsed;
  const setCollapsed = setDesktopCollapsed;
  const activeFlowRunCount = useActiveFlowRunCount();
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const cancelScheduledNavigationRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelScheduledNavigationRef.current?.();
    cancelScheduledNavigationRef.current = null;
    finishSidebarNavigation();
  }, []);

  const latestWidthRef = useRef(sidebarWidth);
  latestWidthRef.current = sidebarWidth;

  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: latestWidthRef.current };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const delta = ev.clientX - dragRef.current.startX;
      const newWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, dragRef.current.startWidth + delta));
      setSidebarWidth(newWidth);
      latestWidthRef.current = newWidth;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(latestWidthRef.current));
      dragRef.current = null;
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [setSidebarWidth]);

  const gateway = useContext(GatewayContext);
  const trashCount = useChatTrashCount();
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const showDevelopmentMenu = DEVELOPMENT_ENABLED && developmentMode;
  const advancedItems = useMemo(() => [
    ...advancedNavItems,
    ...(devMode ? devNavItems : []),
    ...(showDevelopmentMenu ? developmentNavItems : []),
  ], [devMode, showDevelopmentMenu]);
  const routeMenuState = sidebarMenuStateForPath(location.pathname, advancedItems);
  // Accordion: only one top-level section is open at a time. The mobile
  // drawer ignores desktop persistence and starts from the active route.
  const [openMenu, setOpenMenu] = useState<string | null>(() => (
    drawer ? routeMenuState.openMenu : localStorage.getItem(OPEN_MENU_KEY) || null
  ));
  // Advanced and System are sub-sections nested inside Manage.
  const [advancedSubOpen, setAdvancedSubOpen] = useState(
    drawer && routeMenuState.advancedSubOpen,
  );
  const [systemSubOpen, setSystemSubOpen] = useState(
    drawer && routeMenuState.systemSubOpen,
  );
  const { resetChat, selectedAgentId } = useSession();
  const { enabled: projectsEnabled } = useProject();
  // "New chat" composes for the scoped agent (set via the agent picker in the
  // chat list below); main is the default and stays undecorated. The name is
  // shown as a truncated suffix on the nav label.
  const { data: navAgentsData, loading: navAgentsLoading } = useAgentsMonitor();
  const allNavAgents = useMemo(() => navAgentsData?.agents ?? [], [navAgentsData?.agents]);
  const { agents: navAgents, ready: projectNavAgentsReady } = useProjectScopedAgentsState(allNavAgents);
  const chatNavAgents = useMemo(
    () => filterChatCapableAgents(navAgents),
    [navAgents],
  );
  const navAgentsReady = !navAgentsLoading && projectNavAgentsReady;
  const requestedAgentId = sidebarAgentIdForPath(location.pathname, selectedAgentId);
  const projectSelectedAgentId = resolveSidebarAgentScope(chatNavAgents, requestedAgentId, navAgentsReady).agentId;
  const scopedAgentId = projectSelectedAgentId && projectSelectedAgentId !== "main" ? projectSelectedAgentId : null;
  const scopedAgent = scopedAgentId ? chatNavAgents.find((a) => a.id === scopedAgentId) : undefined;
  const scopedAgentName = scopedAgentId ? (scopedAgent?.name || scopedAgent?.identity?.name || scopedAgentId) : null;
  const { settings: siteSettings, initials, derivedAvatarUrl, userAvatarUrl } = useSiteSettings();
  // The uploaded operator avatar: the optimistic just-cropped dataURL if present,
  // otherwise the hosted `/__branding__/user-avatar.png` URL. Two component-local
  // failure flags drive the fallback chain (uploaded → Gravatar → initials) so a
  // 404 on the hosted asset or a Gravatar miss falls through cleanly instead of
  // rendering a broken <img>. Reset whenever a source changes so a fresh upload
  // or a renamed user gets another chance to load.
  const uploadedAvatarSrc = siteSettings.userAvatarDataUrl ?? userAvatarUrl;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [gravatarFailed, setGravatarFailed] = useState(false);
  useEffect(() => {
    setAvatarFailed(false);
    setGravatarFailed(false);
  }, [uploadedAvatarSrc, derivedAvatarUrl]);

  const resolvedAvatarSrc =
    (!avatarFailed ? uploadedAvatarSrc : undefined)
    ?? (!gravatarFailed ? derivedAvatarUrl : null)
    ?? null;
  const visibleNavItems = sidebarNavItemsForPresentation(presentation);
  const showPinnedNewChat = visibleNavItems.some((item) => item.to === "/");

  const emptyTrash = useCallback(async () => {
    setEmptyingTrash(true);
    let removed = 0;
    const failed = new Map<string, TrashOperationFailure>();
    try {
      const snapshot = await listAllTrashedChats(gateway);
      for (const chat of trashSubtreeRoots(snapshot.sessions)) {
        try {
          removed += await permanentlyDeleteChat(gateway, chat);
        } catch (error) {
          failed.set(chat.sessionKey, {
            title: chatTitleOrDefault(chat.title),
            message: errorMessage(error, "The chat could not be permanently deleted."),
          });
        }
      }
      if (failed.size > 0) {
        const failures = [...failed.values()];
        showPersistentTrashError(
          `${failed.size} ${failed.size === 1 ? "chat" : "chats"} could not be permanently deleted`,
          describeTrashFailures(
            failures,
            removed > 0 ? `${removed} ${removed === 1 ? "chat was" : "chats were"} permanently deleted.` : undefined,
          ),
        );
      } else {
        toast.success(removed === 1 ? "Trash emptied: 1 chat deleted" : `Trash emptied: ${removed} chats deleted`);
      }
    } catch (error) {
      showPersistentTrashError(errorMessage(error, "Trash could not be emptied."));
    } finally {
      setEmptyingTrash(false);
      setEmptyTrashOpen(false);
    }
  }, [gateway]);

  // Bumped on nav interactions that don't necessarily change the route
  // (menu section toggles, standalone clicks on the current page) so the
  // chat list's agent picker can collapse itself on any nav click.
  const [menuPulse, setMenuPulse] = useState(0);

  const toggleMenu = useCallback((key: string) => {
    setMenuPulse((p) => p + 1);
    setOpenMenu((prev) => {
      const next = prev === key ? null : key;
      if (!drawer) {
        if (next) localStorage.setItem(OPEN_MENU_KEY, next);
        else localStorage.removeItem(OPEN_MENU_KEY);
      }
      return next;
    });
  }, [drawer]);

  const handleManageClick = useCallback(() => {
    if (collapsed) {
      setMenuPulse((p) => p + 1);
      setCollapsed(false);
      setOpenMenu("manage");
      if (!drawer) localStorage.setItem(OPEN_MENU_KEY, "manage");
      return;
    }
    toggleMenu("manage");
  }, [collapsed, drawer, setCollapsed, toggleMenu]);

  const manageMenuOpen = openMenu === "manage";
  const isManageItemActive = manageNavItems.some((item) => sidebarPathMatches(location.pathname, item.to));
  const isSystemItemActive = systemNavItems.some((item) => sidebarPathMatches(location.pathname, item.to));
  const isDevItemActive = advancedItems.some((item) => sidebarPathMatches(location.pathname, item.to));
  const isAutomationsItemActive = AUTOMATIONS_PATHS.some(
    (route) => sidebarPathMatches(location.pathname, route),
  );

  // The route's parent menu section follows navigation: landing anywhere
  // inside a section — from its own child rows, an in-page link, or a deep
  // link — opens that section (and, for Advanced, the Manage section it
  // nests in) so the sidebar always shows where you are. Only navigation
  // re-runs this, so manually closing a section while sitting on one of its
  // pages sticks until the next route change.
  useEffect(() => {
    if (drawer) {
      setOpenMenu(routeMenuState.openMenu);
      setAdvancedSubOpen(routeMenuState.advancedSubOpen);
      setSystemSubOpen(routeMenuState.systemSubOpen);
      return;
    }
    const open = (key: string) => {
      setOpenMenu(key);
      localStorage.setItem(OPEN_MENU_KEY, key);
    };
    if (isAutomationsItemActive) {
      open("/automations");
    } else if (isDevItemActive) {
      open("manage");
      setAdvancedSubOpen(true);
    } else if (isSystemItemActive) {
      open("manage");
      setSystemSubOpen(true);
    } else if (isManageItemActive) {
      open("manage");
    }
    // location.pathname is a dep in its own right so moving BETWEEN two
    // children of the same section still re-asserts that section open.
  }, [
    drawer,
    isAutomationsItemActive,
    isDevItemActive,
    isManageItemActive,
    isSystemItemActive,
    location.pathname,
    routeMenuState.advancedSubOpen,
    routeMenuState.openMenu,
    routeMenuState.systemSubOpen,
  ]);

  // "New chat" lights up only when the chat surface shows a BLANK chat; an
  // open session highlights its own row in the recent list instead.
  const isNewChatActive = isNewChatPath(location.pathname);

  // Collapse any open nav menu section. Standalone nav items do this on
  // click; the recent-chats list does it too (via onNavigate) so opening a
  // chat doesn't leave a stale expanded section above the thread list.
  // Collapse the nav's menu sections only -- no pulse, so the agent picker
  // can call it without closing itself. The picker invokes this when it
  // opens and when an agent is picked, so only one menu is open at a time.
  const collapseNavSections = useCallback(() => {
    setOpenMenu(null);
    if (!drawer) localStorage.removeItem(OPEN_MENU_KEY);
    setAdvancedSubOpen(false);
    setSystemSubOpen(false);
  }, [drawer]);
  // Nav-side collapse: the sections AND (via the pulse) the agent picker.
  const collapseMenus = useCallback(() => {
    setMenuPulse((p) => p + 1);
    collapseNavSections();
  }, [collapseNavSections]);

  const navigateAfterSidebarReveal = useCallback((to: string) => {
    if (drawer) {
      navigate(to);
      onNavigate?.();
      return;
    }
    runAfterSidebarReveal(() => navigate(to));
  }, [drawer, navigate, onNavigate, runAfterSidebarReveal]);

  const handleSidebarRouteClick = useCallback((
    event: React.MouseEvent<HTMLAnchorElement>,
    destination: string,
    surface: "chat" | "page",
    beforeNavigation?: () => void,
  ) => {
    if (
      event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
      || event.currentTarget.hasAttribute("download")
      || (event.currentTarget.getAttribute("target") ?? "_self") !== "_self"
    ) {
      return;
    }

    event.preventDefault();
    if (cancelScheduledNavigationRef.current) {
      cancelScheduledNavigationRef.current();
      cancelScheduledNavigationRef.current = null;
      finishSidebarNavigation();
    }

    if (destination === location.pathname) {
      beforeNavigation?.();
      onNavigate?.();
      return;
    }

    const feedbackStarted = surface === "chat"
      ? beginSidebarChatNavigation(event.currentTarget)
      : beginSidebarPageNavigation(event.currentTarget);
    const finishNavigation = () => {
      cancelScheduledNavigationRef.current = null;
      beforeNavigation?.();
      navigate(destination);
      onNavigate?.();
    };
    cancelScheduledNavigationRef.current = feedbackStarted
      ? afterNextPaint(finishNavigation)
      : null;
    if (!feedbackStarted) finishNavigation();
  }, [location.pathname, navigate, onNavigate]);

  const handleSidebarNavigate = useCallback(() => {
    collapseMenus();
    onNavigate?.();
  }, [collapseMenus, onNavigate]);

  const handleDesktopSidebarClickCapture = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (!shouldDeferNavigation) {
      revealOnSidebarInteraction();
      return;
    }

    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest("a[href]");
    if (!anchor || !event.currentTarget.contains(anchor)) {
      revealOnSidebarInteraction();
      return;
    }
    if (anchor.hasAttribute("download") || (anchor.getAttribute("target") ?? "_self") !== "_self") return;

    const href = anchor.getAttribute("href");
    if (!href?.startsWith("/")) return;
    event.preventDefault();
    event.stopPropagation();

    let destination = href;
    let beforeNavigation: (() => void) | undefined;
    if (href === "/") {
      destination = scopedAgentId ? `/chat/${scopedAgentId}` : "/";
      beforeNavigation = () => {
        resetChat(scopedAgentId ?? undefined);
        collapseMenus();
      };
    } else {
      const item = visibleNavItems.find((candidate) => candidate.to === href);
      if (item && !item.children) beforeNavigation = collapseMenus;
    }

    if (cancelScheduledNavigationRef.current) {
      cancelScheduledNavigationRef.current();
      cancelScheduledNavigationRef.current = null;
      finishSidebarNavigation();
    }
    if (destination !== location.pathname) {
      if (href === "/") beginSidebarChatNavigation(anchor as HTMLElement);
      else beginSidebarPageNavigation(anchor as HTMLElement);
    }
    runAfterSidebarReveal(() => {
      beforeNavigation?.();
      navigate(destination);
    });
  }, [
    collapseMenus,
    location.pathname,
    navigate,
    resetChat,
    revealOnSidebarInteraction,
    runAfterSidebarReveal,
    scopedAgentId,
    shouldDeferNavigation,
    visibleNavItems,
  ]);

  const handleDesktopSidebarTransitionEnd = useCallback((event: React.TransitionEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && event.propertyName === "width") {
      finishSidebarReveal();
    }
  }, [finishSidebarReveal]);

  // The nav block. Rendered directly in the icon rail when collapsed;
  // when expanded it is passed into SidebarRecentChats as topContent so the
  // whole sidebar body (nav + agent scope + chats) shares one scroller.
  // pb-1 (not py-2's 8px) so the agent-scope row below the nav sits the
  // same 4px (space-y-1) gap the nav items keep between themselves.
  const navSection = (
      <nav className={`${collapsed ? "pt-1.5 pb-3 px-1 space-y-1.5" : "pt-1 pb-1 pl-3 space-y-1"} shrink-0`}>
        {/* Expanded: "New chat" is NOT in this (scrolling) list -- it renders
            as the pinned newChatRow above the scroller so it stays at the top
            however deep the chat list is scrolled. (CSS sticky can't do this:
            a sticky row can never escape its parent nav's box, which scrolls
            away entirely.) The collapsed icon rail doesn't scroll, so there
            it stays inline. */}
        {visibleNavItems.filter((item) => collapsed || item.to !== "/").map((item) => {
          const isActive = item.to === "/"
            ? isNewChatActive
            : item.to === "/automations"
              ? isAutomationsItemActive
              : location.pathname === item.to;
          // A parent whose CHILD is the current page shows the light accent
          // bar; the child row itself carries the primary selected colour.
          // Only leaf items get the primary treatment directly.
          const newChatClasses = isActive
            ? item.children
              ? "bg-sidebar-accent text-brand-icon"
              : "bg-sidebar-primary text-sidebar-primary-foreground shadow-sm"
            : "text-sidebar-foreground hover:bg-sidebar-accent";
          const iconColorClass = isActive && !item.children ? "text-sidebar-primary-foreground" : "text-brand-icon";
          return (
            <div key={item.to}>
              <div className="relative">
                <NavLink
                  to={item.to}
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={isActive && !item.children ? "true" : undefined}
                  data-sidebar-navigation-parent-key={item.children ? item.to : undefined}
                  data-sidebar-navigation-parent-keys={item.children ? item.to : undefined}
                  onClick={(e) => {
                    const destination = item.to === "/" && scopedAgentId
                      ? `/chat/${scopedAgentId}`
                      : item.to;
                    handleSidebarRouteClick(
                      e,
                      destination,
                      item.to === "/" ? "chat" : "page",
                      () => {
                        if (item.to === "/") resetChat(scopedAgentId ?? undefined);
                        // Standalone top-level item (no children): collapse any
                        // open menu section so a sibling doesn't linger open.
                        if (!item.children) collapseMenus();
                      },
                    );
                  }}
                  className={`${collapsed ? "w-11 h-11 mx-auto justify-center rounded-full" : "px-2.5 py-1.5 gap-2 rounded-l-full"} flex items-center text-sm font-normal ${newChatClasses}`}
                  title={collapsed ? item.label : item.to === "/" && scopedAgentName ? `${item.label} – ${scopedAgentName}` : undefined}
                >
                  <item.icon className={`w-5 h-5 shrink-0 ${iconColorClass}`} strokeWidth={2} />
                  {!collapsed && (
                    <>
                      <span className="flex-1 min-w-0 truncate">
                        {item.label}
                        {item.to === "/" && scopedAgentName && (
                          <span className={isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}> – {scopedAgentName}</span>
                        )}
                      </span>
                      {item.to === "/automations" && activeFlowRunCount > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))] text-[10px] font-semibold tabular-nums">
                          {activeFlowRunCount}
                        </span>
                      )}
                      {item.children && (
                        <ChevronDown
                          className={`w-4 h-4 opacity-60 transition-transform ${(openMenu === item.to) ? "" : "-rotate-90"}`}
                        />
                      )}
                    </>
                  )}
                </NavLink>
                {item.children && !collapsed && (
                  <button
                    type="button"
                    aria-label={`${openMenu === item.to ? "Collapse" : "Expand"} ${item.label}`}
                    aria-expanded={openMenu === item.to}
                    className="absolute right-0 top-0 z-10 h-full w-1/4 cursor-pointer rounded-r-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleMenu(item.to); }}
                  />
                )}
              </div>
              {item.children && (openMenu === item.to) && !collapsed && item.children.map((child) => {
                const childActive = location.pathname === child.to || location.pathname.startsWith(child.to + "/");
                return (
                  <NavLink
                    key={child.to}
                    to={child.to}
                    data-sidebar-navigation-row
                    data-sidebar-navigation-current={childActive ? "true" : undefined}
                    data-sidebar-navigation-parent-keys={item.to}
                    onClick={(event) => handleSidebarRouteClick(event, child.to, "page")}
                    className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                      childActive ? "bg-sidebar-primary text-sidebar-primary-foreground" : "text-sidebar-foreground hover:bg-sidebar-accent"
                    }`}
                  >
                    <child.icon className={`w-4 h-4 shrink-0 ${childActive ? "text-sidebar-primary-foreground" : "text-brand-icon"}`} strokeWidth={2} />
                    <span>{child.label}</span>
                  </NavLink>
                );
              })}
            </div>
          );
        })}
        <button
          type="button"
          data-sidebar-navigation-row
          data-sidebar-navigation-parent-key="manage"
          aria-expanded={manageMenuOpen}
          onClick={handleManageClick}
          title={collapsed ? "Manage" : undefined}
          className={`${collapsed ? "w-11 h-11 mx-auto justify-center rounded-full" : "px-2.5 py-1.5 gap-2 w-full rounded-l-full"} flex items-center text-sm font-normal ${
            isManageItemActive ? "bg-sidebar-accent text-brand-icon" : "text-sidebar-foreground hover:bg-sidebar-accent"
          }`}
        >
          <LayoutGrid className="w-5 h-5 shrink-0 text-brand-icon" strokeWidth={2} />
          {!collapsed && (
            <>
              <span className="flex-1 text-left">Manage</span>
              <ChevronRight className={`w-4 h-4 text-muted-foreground transition-transform ${manageMenuOpen ? "rotate-90" : ""}`} />
            </>
          )}
        </button>
        {manageMenuOpen && !collapsed && (
          <>
            {manageNavItems.filter((item) => item.to !== PROJECT_ROUTE || projectsEnabled).map((item) => {
              const isActive = location.pathname === item.to || location.pathname.startsWith(item.to + "/");
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={isActive ? "true" : undefined}
                  data-sidebar-navigation-parent-keys="manage"
                  onClick={(event) => handleSidebarRouteClick(event, item.to, "page", () => {
                    setAdvancedSubOpen(false);
                    setSystemSubOpen(false);
                  })}
                  className={`flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                    isActive ? "bg-sidebar-primary text-sidebar-primary-foreground" : "text-sidebar-foreground hover:bg-sidebar-accent"
                  }`}
                >
                  <item.icon className={`w-4 h-4 shrink-0 ${isActive ? "text-sidebar-primary-foreground" : "text-brand-icon"}`} strokeWidth={2} />
                  <span className="flex-1">{item.label}</span>
                </NavLink>
              );
            })}
            {/* System is nested INSIDE Manage (above Advanced) -- its own toggle. */}
            <button
              type="button"
              data-sidebar-navigation-row
              data-sidebar-navigation-parent-key="system"
              aria-expanded={systemSubOpen}
              onClick={() => { setSystemSubOpen((v) => !v); setAdvancedSubOpen(false); setMenuPulse((p) => p + 1); }}
              className={`flex w-full items-center gap-3 pl-7 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                isSystemItemActive ? "bg-sidebar-accent text-brand-icon" : "text-sidebar-foreground hover:bg-sidebar-accent"
              }`}
            >
              <Server className="w-4 h-4 shrink-0 text-brand-icon" strokeWidth={2} />
              <span className="flex-1 text-left">System</span>
              <ChevronRight className={`w-4 h-4 text-muted-foreground transition-transform ${systemSubOpen ? "rotate-90" : ""}`} />
            </button>
            {systemSubOpen && systemNavItems.map((item) => {
              const isActive = location.pathname === item.to || location.pathname.startsWith(item.to + "/");
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={isActive ? "true" : undefined}
                  data-sidebar-navigation-parent-keys="manage system"
                  onClick={(event) => handleSidebarRouteClick(event, item.to, "page")}
                  className={`flex items-center gap-3 pl-11 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                    isActive ? "bg-sidebar-primary text-sidebar-primary-foreground" : "text-sidebar-foreground hover:bg-sidebar-accent"
                  }`}
                >
                  <item.icon className={`w-4 h-4 shrink-0 ${isActive ? "text-sidebar-primary-foreground" : "text-brand-icon"}`} strokeWidth={2} />
                  <span>{item.label}</span>
                </NavLink>
              );
            })}
            {advancedItems.length > 0 && (
              <>
                {/* Advanced is nested INSIDE Manage -- its own independent toggle. */}
                <button
                  type="button"
                  data-sidebar-navigation-row
                  data-sidebar-navigation-parent-key="advanced"
                  aria-expanded={advancedSubOpen}
                  onClick={() => { setAdvancedSubOpen((v) => !v); setSystemSubOpen(false); setMenuPulse((p) => p + 1); }}
                  className={`flex w-full items-center gap-3 pl-7 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                    isDevItemActive ? "bg-sidebar-accent text-brand-icon" : "text-sidebar-foreground hover:bg-sidebar-accent"
                  }`}
                >
                  <FlaskConical className="w-4 h-4 shrink-0 text-brand-icon" strokeWidth={2} />
                  <span className="flex-1 text-left">Advanced</span>
                  <ChevronRight className={`w-4 h-4 text-muted-foreground transition-transform ${advancedSubOpen ? "rotate-90" : ""}`} />
                </button>
                {advancedSubOpen && advancedItems.map((item) => {
                  const isActive = location.pathname === item.to || location.pathname.startsWith(item.to + "/");
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      data-sidebar-navigation-row
                      data-sidebar-navigation-current={isActive ? "true" : undefined}
                      data-sidebar-navigation-parent-keys="manage advanced"
                      onClick={(event) => handleSidebarRouteClick(event, item.to, "page")}
                      className={`flex items-center gap-3 pl-11 pr-3 py-1.5 rounded-l-full text-sm font-normal ${
                        isActive ? "bg-sidebar-primary text-sidebar-primary-foreground" : "text-sidebar-foreground hover:bg-sidebar-accent"
                      }`}
                    >
                      <item.icon className={`w-4 h-4 shrink-0 ${isActive ? "text-sidebar-primary-foreground" : "text-brand-icon"}`} strokeWidth={2} />
                      <span>{item.label}</span>
                    </NavLink>
                  );
                })}
              </>
            )}
          </>
        )}

      </nav>
  );

  // Pinned desktop "New chat" row (expanded sidebar only): sits ABOVE the scroller so
  // it stays at the top of the sidebar no matter how far the list below is
  // scrolled. Same behaviour as the old in-nav row: fresh chat for the scoped
  // agent, bare "/" for main.
  const newChatRow = (
    <div className="shrink-0">
      <NavLink
        to="/"
        data-sidebar-navigation-row
        data-sidebar-navigation-current={isNewChatActive ? "true" : undefined}
        onClick={(event) => handleSidebarRouteClick(
          event,
          scopedAgentId ? `/chat/${scopedAgentId}` : "/",
          "chat",
          () => {
            resetChat(scopedAgentId ?? undefined);
            collapseMenus();
          },
        )}
        className={`px-2.5 py-1.5 gap-2 rounded-l-full flex items-center text-sm font-normal ${
          isNewChatActive
            ? "bg-sidebar-primary text-sidebar-primary-foreground shadow-sm"
            : "text-sidebar-foreground hover:bg-sidebar-accent"
        }`}
        title={scopedAgentName ? `New chat – ${scopedAgentName}` : undefined}
      >
        <MessageSquare className={`w-5 h-5 shrink-0 ${isNewChatActive ? "text-sidebar-primary-foreground" : "text-brand-icon"}`} strokeWidth={2} />
        <span className="flex-1 min-w-0 truncate">
          New chat
          {scopedAgentName && (
            <span className={isNewChatActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}> – {scopedAgentName}</span>
          )}
        </span>
      </NavLink>
    </div>
  );

  const userAvatar = resolvedAvatarSrc ? (
    <img
      src={resolvedAvatarSrc}
      alt=""
      className="h-full w-full object-cover"
      draggable={false}
      onError={() => {
        // Advance one rung down the fallback chain: hosted/uploaded avatar →
        // Gravatar → initials.
        if (uploadedAvatarSrc && !avatarFailed) setAvatarFailed(true);
        else setGravatarFailed(true);
      }}
    />
  ) : (
    <span className="text-sm font-bold tracking-wider">{initials}</span>
  );

  const sidebarContent = (
    <>
      {/* Collapsed rail: the nav renders here on its own (the chats section
          below is hidden). Expanded: New chat pins above the scroller and the
          rest of the nav rides inside SidebarRecentChats' scroller as
          topContent, so exactly one copy of each exists. */}
      {collapsed ? (
        <div className="pt-2 shrink-0">
          {navSection}
        </div>
      ) : showPinnedNewChat ? (
        <div className="pt-2 pl-3 shrink-0 space-y-1">
          {newChatRow}
        </div>
      ) : null}

      {/* Recent chats -- fills remaining space. Kept mounted and merely
          hidden when collapsed (display:none via `hidden`, layout-
          transparent via `contents` when shown) so expanding doesn't re-mount
          and re-fetch the list -- that re-draw was the jerk on open. */}
      <div className={collapsed ? "hidden" : "contents"}>
        <SidebarRecentChats agents={navAgents} agentsReady={navAgentsReady} onNavigate={handleSidebarNavigate} menuPulse={menuPulse} onPickerActivity={collapseNavSections} topContent={collapsed ? null : navSection} />
      </div>

      {/*
       * Bottom-pinned unified user card. One row: avatar + name/role
       * stacked + settings + logout + collapse, all together so it
       * reads as a single "you" block instead of a floating card with
       * orphaned icons underneath (first iteration of this move had a
       * gap between card and icon row — looked broken). Matches the
       * Slack/Discord/VS Code pattern of one consolidated identity
       * footer. Avatar click still doubles as collapse trigger so the
       * gesture operators already know keeps working.
       *
       * `mt-auto` pins the whole block to the bottom of the flex
       * column when the recent-chats list above is short.
       */}
      <div className={`mt-auto shrink-0 border-t border-sidebar-border ${collapsed ? "py-3 px-2" : "py-3 px-3"}`}>
        <div className={`flex items-center gap-2 ${collapsed ? "flex-col" : ""}`}>
          {/*
           * Avatar precedence:
           *   1. uploadedAvatarSrc -- hosted /__branding__/user-avatar.png
           *      (or the optimistic just-cropped dataURL)
           *   2. derivedAvatarUrl -- Gravatar from userName if email-shaped
           *   3. initials in a navy circle -- text fallback
           * Brand logos do NOT show here -- this card is the person,
           * not the company.
           */}
          {drawer ? (
            <div
              aria-hidden="true"
              className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-sidebar-primary text-sidebar-primary-foreground"
            >
              {userAvatar}
            </div>
          ) : (
            <button
              onClick={previewActive ? requestHide : () => setCollapsed(!collapsed)}
              className={`shrink-0 rounded-full bg-sidebar-primary text-sidebar-primary-foreground flex items-center justify-center overflow-hidden cursor-pointer transition-colors hover:bg-sidebar-primary/90 ${collapsed ? "w-9 h-9" : "w-10 h-10"}`}
              title={previewActive ? "Hide sidebar" : collapsed ? "Expand sidebar" : "Collapse sidebar"}
            >
              {userAvatar}
            </button>
          )}
          {!collapsed && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={`min-w-0 flex-1 text-left rounded-md hover:bg-sidebar-accent/60 transition-colors px-1.5 py-1 -mx-1.5 -my-1 flex items-center gap-1.5 ${drawer ? "min-h-11" : ""}`}
                    title="Account menu"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-sm text-sidebar-foreground truncate leading-tight tracking-tight">{siteSettings.userName}</div>
                      {siteSettings.userRole && (
                        <div className="text-[11px] text-muted-foreground truncate leading-tight mt-0.5">{siteSettings.userRole}</div>
                      )}
                    </div>
                    <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" strokeWidth={2} />
                  </button>
                </DropdownMenuTrigger>
                <AccountMenuContent
                  side="top"
                  align="start"
                  onSettings={() => {
                    if (drawer) navigateAfterSidebarReveal("/settings");
                    else navigate("/settings");
                  }}
                  onHelp={onNavigate}
                  onLogout={async () => {
                    if (!isDirectMode()) {
                      try {
                        const config = loadConfig();
                        const api = createEasyAuthApi(getEasyAuthUrl(), () => config.sidecarToken);
                        await api.logout();
                      } catch { /* best-effort */ }
                    }
                    saveConfig({ ...defaultConfig });
                    clearAllDeviceTokens();
                    gateway.disconnect();
                    onNavigate?.();
                  }}
                />

              </DropdownMenu>
              {trashCount > 0 && (
                <TrashIconContextMenu onEmpty={() => setEmptyTrashOpen(true)}>
                  <button
                    onClick={() => navigateAfterSidebarReveal("/trash")}
                    className={`relative shrink-0 rounded-lg flex items-center justify-center transition-colors ${drawer ? "h-11 w-11" : "h-9 w-9"} ${location.pathname === "/trash" ? "bg-sidebar-accent text-sidebar-foreground" : "text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent"}`}
                    title={`Trash (${trashCount})`}
                    aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
                  >
                    <Trash2 className="w-4 h-4" strokeWidth={2} />
                    <span className="absolute -right-1 -top-1 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground tabular-nums">
                      {trashCount > 99 ? "99+" : trashCount}
                    </span>
                  </button>
                </TrashIconContextMenu>
              )}
              <button
                onClick={() => navigateAfterSidebarReveal("/settings")}
                className={`shrink-0 rounded-lg items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors ${drawer ? "flex h-11 w-11" : "hidden h-8 w-8 md:flex"}`}
                title="Settings"
                aria-label="Settings"
              >
                <Settings className="w-4 h-4" strokeWidth={2} />
              </button>
            </>
          )}
          {collapsed && (
            <>
            {trashCount > 0 && (
              <TrashIconContextMenu collapsed onEmpty={() => setEmptyTrashOpen(true)}>
                <button
                  onClick={() => navigateAfterSidebarReveal("/trash")}
                  className={`relative shrink-0 w-9 h-9 rounded-md flex items-center justify-center transition-colors ${location.pathname === "/trash" ? "bg-sidebar-accent text-sidebar-foreground" : "text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent"}`}
                  title={`Trash (${trashCount})`}
                  aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
                >
                  <Trash2 className="w-4 h-4" strokeWidth={2} />
                  <span className="absolute -right-1 -top-1 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground tabular-nums">
                    {trashCount > 99 ? "99+" : trashCount}
                  </span>
                </button>
              </TrashIconContextMenu>
            )}
            <button
              onClick={() => navigateAfterSidebarReveal("/settings")}
              className="shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
              title="Settings"
            >
              <Settings className="w-4 h-4" strokeWidth={2} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="shrink-0 w-7 h-6 rounded-md flex items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
                  title="Account menu"
                >
                  <ChevronDown className="w-4 h-4" strokeWidth={2} />
                </button>
              </DropdownMenuTrigger>
              <AccountMenuContent
                side="right"
                align="start"
                onSettings={() => navigate("/settings")}
                onHelp={onNavigate}
                onLogout={async () => {
                  if (!isDirectMode()) {
                    try {
                      const config = loadConfig();
                      const api = createEasyAuthApi(getEasyAuthUrl(), () => config.sidecarToken);
                      await api.logout();
                    } catch { /* best-effort */ }
                  }
                  saveConfig({ ...defaultConfig });
                  clearAllDeviceTokens();
                  gateway.disconnect();
                  onNavigate?.();
                }}
              />
            </DropdownMenu>
            </>
          )}
        </div>
      </div>
    </>
  );

  return (
    <>
      {drawer ? (
        <aside
          data-sidebar-navigation-scope
          data-mobile-sidebar-drawer
          className="flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground overscroll-contain [&_[data-sidebar-navigation-row]]:min-h-11 [&_[data-sidebar-touch-target]]:min-h-11 [&_[data-sidebar-touch-target]]:min-w-11"
        >
          {sidebarContent}
        </aside>
      ) : !overrideHidden ? <aside
        data-sidebar-navigation-scope
        className={`hidden md:flex flex-col bg-sidebar border-r border-sidebar-border h-full overflow-hidden relative shrink-0 transition-[width,border] [transition-duration:90ms] ${
          collapsed ? "w-[54px]" : ""
        }`}
        style={!collapsed ? { width: sidebarWidth } : undefined}
        onClickCapture={handleDesktopSidebarClickCapture}
        onTransitionEnd={handleDesktopSidebarTransitionEnd}
      >
        {sidebarContent}
        {/* The floating scrollbar uses z-30. Keep the outer 4px seam above it
            so resizing remains available while leaving the inner track draggable. */}
        {!collapsed && (
          <div
            onMouseDown={onDragStart}
            className="absolute right-0 top-0 bottom-0 z-40 w-1 cursor-col-resize transition-colors hover:bg-primary/20"
          />
        )}
      </aside> : null}

      {/* Edge toggle tab — mirrors the right-panel pill but smaller,
          sits at the sidebar's right seam, follows branding via
          --brand-icon. Replaces the in-header collapse button. */}
      {!drawer && !overrideHidden && (
        <button
          onClick={() => setCollapsed(!collapsed)}
          style={{ left: collapsed ? 54 : sidebarWidth }}
          // The `left` x is the sidebar's right edge (the seam). Expanded: centre
          // the tab on it (-translate-x-1/2). Collapsed: nudge it right so ~3/4
          // sits past the seam (-translate-x-1/4).
          className={`fixed bottom-20 z-30 hidden md:flex h-10 w-5 ${collapsed ? "-translate-x-1/4" : "-translate-x-1/2"} items-center justify-center rounded-lg bg-card border border-[hsl(var(--brand-icon))] text-[hsl(var(--brand-icon))] shadow-md hover:bg-[hsl(var(--brand-icon))]/10 transition-all [transition-duration:90ms] cursor-pointer`}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          {collapsed
            ? <ChevronRight className="h-4 w-4" strokeWidth={2.5} />
            : <ChevronLeft className="h-4 w-4" strokeWidth={2.5} />}
        </button>
      )}

      <AlertDialog open={emptyTrashOpen} onOpenChange={(open) => { if (!emptyingTrash) setEmptyTrashOpen(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Empty Trash now?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete {trashCount} {trashCount === 1 ? "chat" : "chats"}, including their session records, links and transcript files. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={emptyingTrash}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={emptyingTrash}
              onClick={(event) => {
                event.preventDefault();
                void emptyTrash();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {emptyingTrash ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              {emptyingTrash ? "Emptying Trash…" : "Empty Trash now"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Inline M button shown in the header when sidebar is fully hidden (wide preview). */
/** PanelLeft icon button shown in the header when sidebar is hidden (wide preview). */
export function SidebarRestoreButton() {
  /*
   * Show the restore button whenever the sidebar is `overrideHidden`,
   * regardless of `previewActive`. The earlier `!overrideHidden ||
   * !previewActive` guard left operators stuck with no way to bring the
   * sidebar back if they got into the {hidden, no-preview} state
   * (which happens e.g. on first load on a narrow viewport, or after
   * any `requestHide` call without a subsequent preview reset).
   */
  const { overrideHidden, requestShow } = useSidebarCollapse();
  if (!overrideHidden) return null;
  return (
    <button
      onClick={requestShow}
      className="flex items-center justify-center w-8 h-8 rounded-xl hover:bg-white/10 transition-colors text-white/80 hover:text-white cursor-pointer shrink-0"
      title="Show sidebar"
    >
      <PanelLeft className="w-5 h-5" />
    </button>
  );
}
