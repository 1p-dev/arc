/** Fetches and paginates the sidebar's chat list for the current scope. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Folder } from "lucide-react";
import { isSidebarAgentVisible, sidebarRowVisibility, SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS, SIDEBAR_HIDDEN_AGENTS, SIDEBAR_HIDDEN_KEY_FRAGMENTS, isEngramTerminalSessionChange } from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { isUnreadOnlySidebarFilter, sidebarChatsListFilter, sidebarFilterScopeKey, type SidebarFilter } from "@/lib/sidebarFilter";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { chatFolderKey, type ChatFolderRef, type ChatFolderStats } from "@/hooks/useChatFolders";
import { SIDEBAR_PAGE, SIDEBAR_POLL_INTERVAL, SIDEBAR_SCOPE_CACHE, type SessionIndexListRow, type SidebarChatCursor, type SidebarChatPagePayload, type SidebarFolderPageSeed, type SidebarScopeCache, type SidebarSession, markSidebarFolderSeedsRead, markSidebarFolderSeedsReadInScope, markSidebarRowsRead, markSidebarRowsReadInScope, mergeUniqueSidebarSessions, patchSidebarFolderSeedsTitle, patchSidebarRowsProject, patchSidebarRowsTitle, patchSidebarScopeCacheTitles, removeMovedChatFromFolderSeeds, removeSidebarFolderSeedRows, rowToSidebarSession, sidebarProjectPatchFromIndexEvent, sidebarReadPatchFromIndexEvent, sidebarScopeSeed, sidebarTitlePatchFromIndexEvent } from "./session-rows";
import { sidebarIndexEventVerdict } from "./sidebar-index-events";
import { readPinnedRows, readRowsUpTo, readSidebarRow } from "./sidebar-list-reads";
import { placeSidebarFolderRow, placeSidebarRow, raisePinnedRow, refreshPinnedRow, rowsBelowHead } from "./sidebar-row-patch";
import type { SidebarFolderRows } from "./useSidebarFolderPages";
import { createThrottledTask } from "@/lib/throttledTask";

/** A burst of list-changing events (a bulk trash, a pin and its title) is
 *  gathered into one list read this long after its last event. */
const SIDEBAR_STRUCTURAL_COALESCE_MS = 250;
/** Messages in chats the view does not hold yet read the list at most once
 *  per this window (the first at once, the rest at its end). */
const SIDEBAR_MAYBE_NEW_WINDOW_MS = 3_000;
/** Messages in held chats are gathered this long, then each chat's row is
 *  read once. */
const SIDEBAR_ROW_PATCH_COALESCE_MS = 300;
/** The most rows read in one go; the others follow, as many each time. A
 *  list read would not do instead: it leaves the rows below the first page
 *  and in the folders as they were. */
const SIDEBAR_ROW_PATCH_MAX = 12;
/** How long a chat a list read showed is not in this view stays ignored.
 *  Short, because a chat whose message here was bookkeeping (which moves no
 *  list) would otherwise be ignored when its real messages come. */
const SIDEBAR_OUT_OF_SCOPE_TTL_MS = 60_000;

/** A row read again, and where it goes besides the lists that hold it. */
type PlacedRow = {
  fresh: SidebarSession;
  /** Read for a message, which puts a pinned chat on top. */
  raisesPin: boolean;
  insertIntoRecent: boolean;
  insertIntoFolders: readonly string[];
};
const placePinnedRow = (rows: SidebarSession[], fresh: SidebarSession, raisesPin: boolean) =>
  (raisesPin ? raisePinnedRow : refreshPinnedRow)(rows, fresh);
/** The three lists whose rows can change while the list is being read. */
type RowLists = Pick<SidebarScopeCache, "sessions" | "pinned" | "folderPages">;

/** The three lists with a row read again in its place. An unread-only view drops a chat that has been read. */
function placeInLists<Lists extends RowLists>(
  lists: Lists,
  { fresh, raisesPin, insertIntoRecent, insertIntoFolders }: PlacedRow,
  unreadOnly: boolean,
): Lists {
  return {
    ...lists,
    sessions: placeSidebarRow(lists.sessions, fresh, unreadOnly && !fresh.unread, insertIntoRecent),
    pinned: placePinnedRow(lists.pinned, fresh, raisesPin),
    folderPages: placeSidebarFolderRow(lists.folderPages, fresh, insertIntoFolders).pages,
  };
}

export function useSidebarSessions(
  agents: { id: string }[],
  filterAgentId: string | null | undefined,
  projectId: string,
  allProjects: boolean,
  allProjectFolders: boolean,
  projectOrganisation: boolean,
  filter: SidebarFilter,
  scopeReady: boolean,
  folderMembershipRevision: number,
  folderPrefetchFolders: readonly ChatFolderRef[],
  loadAllPinned: boolean,
  /**
   * Fetch the pinned rows even with folder organisation off. The site's
   * sidebar shows pins as part of its organisation, so it never needed the
   * two apart; the Sidekick side panel has no folder tree yet and still
   * has a Pinned section, which stayed empty until this (operator,
   * 2026-09-13: "i cant see my pinned chats in web panel").
   */
  pinnedWithoutOrganisation = false,
  /** The rows the folder pages' own hook has loaded; their messages come through here too. */
  folderRows?: RefObject<SidebarFolderRows | null>,
) {
  const folderPrefetchKey = JSON.stringify(folderPrefetchFolders);
  const stableFolderPrefetchFolders = useMemo(
    () => JSON.parse(folderPrefetchKey) as ChatFolderRef[],
    [folderPrefetchKey],
  );
  const gw = useContext(GatewayContext);
  const projectScopeKey = allProjects ? "all-projects" : `project:${projectId}`;
  const folderScopeKey = allProjectFolders ? "all-folders" : "project-folders";
  const organisationScopeKey = projectOrganisation ? "organised" : "flat";
  const resolvedAllScopeKey = `${filterAgentId ?? ""}::${projectScopeKey}::${folderScopeKey}::${organisationScopeKey}::all`;
  const allScopeKey = scopeReady ? resolvedAllScopeKey : "__pending__";
  // Derived once. A narrowed view gets its own cache scope; only an unread-only
  // view drops a row when it is read (#779: the default Lead view is narrowed,
  // and dropping rows there emptied the cached folder pages a refresh reuses).
  const filterKey = sidebarFilterScopeKey(filter);
  const narrowed = filterKey !== "all:any";
  const unreadOnly = isUnreadOnlySidebarFilter(filter);
  const filterRequest = sidebarChatsListFilter(filter);
  const sortByOperator = filterRequest.participated === true;
  // Rows the server returned for an explicit kinds ask or My chats must not be hidden again here.
  const rowVisible = sidebarRowVisibility(filterRequest.kinds, filterRequest.participated);
  const scopeKey = !scopeReady
    ? "__pending__"
    : narrowed
      ? `${filterAgentId ?? ""}::${projectScopeKey}::${folderScopeKey}::${organisationScopeKey}::${filterKey}`
      : allScopeKey;
  const initialSeed = scopeReady ? sidebarScopeSeed(scopeKey, allScopeKey, narrowed) : undefined;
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
    const cached = scopeReady ? sidebarScopeSeed(scopeKey, allScopeKey, narrowed) : undefined;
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
  // The scope whose rows this hook has kept up to date since it last read all of them. Until then, and after a lost
  // connection, a message may have been missed, so the next read takes every loaded row and not the first page alone.
  const wholeReadScopeRef = useRef<string | null>(null);
  // What changed on screen while a list read was under way, in order: its answer may be older, so it is all done again
  // on that answer.
  const sinceReadRef = useRef<Array<(lists: RowLists) => RowLists>>([]);
  const alsoOnAnswer = useCallback((change: (lists: RowLists) => RowLists) => {
    if (inFlightRef.current) sinceReadRef.current.push(change);
  }, []);
  // The latest read of each row, so that a slow answer never replaces a newer one.
  const rowReadsRef = useRef<Map<string, { raisesPin: boolean }>>(new Map());
  // Chats a list read since the last structural change showed are not in this
  // scope, so their messages are ignored (sidebar-index-events.ts). Reset on a
  // scope switch and on every structural change.
  const outOfScopeRef = useRef<{ scope: string; keys: Map<string, number> }>({ scope: scopeKey, keys: new Map() });
  if (outOfScopeRef.current.scope !== scopeKey) {
    outOfScopeRef.current = { scope: scopeKey, keys: new Map() };
    // Messages in the other view were not heard for this one.
    wholeReadScopeRef.current = null;
  }
  const awaitingListRef = useRef<Set<string>>(new Set());
  // Chats the person wrote in that the view did not hold, until their next message (sidebar-index-events.ts). Kept
  // across a scope switch, whose own read may also come before that message is stored.
  const awaitsMessageRef = useRef<Set<string>>(new Set());
  const filterRequestRef = useRef(filterRequest);
  filterRequestRef.current = filterRequest;
  const filterParticipatedRef = useRef(sortByOperator);
  filterParticipatedRef.current = sortByOperator;

  const hasAgents = agents.length > 0;
  const requestPrefetchFolders = useMemo(
    () => stableFolderPrefetchFolders.filter(
      (folder) => allProjectFolders || folder.projectId === projectId,
    ),
    [allProjectFolders, projectId, stableFolderPrefetchFolders],
  );
  const folderResultKey = useCallback(
    (folder: ChatFolderRef) => allProjectFolders ? chatFolderKey(folder) : folder.folderId,
    [allProjectFolders],
  );

  const doFetch = useCallback(() => {
    if (!scopeReady) {
      setSessions([]); setPinned([]); setHasMore(false); setLoading(true); return;
    }
    if (!hasAgents) {
      setSessions([]); setPinned([]); setLoading(false); return;
    }
    // The rows on screen stay; they are all read again once the connection is back.
    if (gw.status !== "connected") { setLoading(false); return; }
    if (inFlightRef.current) { pendingRef.current = true; return; }
    inFlightRef.current = true;
    // The chats whose messages asked for this read (sidebar-index-events.ts).
    const askedFor = [...awaitingListRef.current];
    awaitingListRef.current.clear();
    const id = ++fetchRef.current;
    setLoading(true);
    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    const whole = wholeReadScopeRef.current !== scopeKey;
    // The event stream sleeps in a hidden tab, and after a reconnect there it goes on from the newest event. So what a
    // hidden tab reads may be old by the time it is shown, and it is all read again then.
    wholeReadScopeRef.current = document.visibilityState === "hidden" ? null : scopeKey;
    sinceReadRef.current = [];
    if (whole) {
      void folderRows?.current?.refresh().then((done) => {
        if (!done) wholeReadScopeRef.current = null;
      });
    }
    const cachedBeforeFetch = SIDEBAR_SCOPE_CACHE.get(scopeKey);
    const membershipChangedBeforeFetch =
      fetchedMembershipRevisionRef.current !== folderMembershipRevision;
    const shouldPrefetchFolders = projectOrganisation && (
      whole
      || membershipChangedBeforeFetch
      || cachedBeforeFetch === undefined
      || requestPrefetchFolders.some(
        (folder) => cachedBeforeFetch.folderPages[folderResultKey(folder)] === undefined,
      )
    );
    const listRequest = {
      ...agentScope,
      projectId,
      allProjects,
      allProjectFolders,
      folder: null,
      includePinned: true,
      ...filterRequest,
      excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
      excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
      allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
    };
    // Folder-aware native query: foldered chats never consume the Recent
    // page, and the aggregate is calculated without loading folder rows.
    const readRecent = async () => {
      const response = await gw.request("sidebar.chats.list", {
        ...listRequest,
        limit: SIDEBAR_PAGE,
        ...(projectOrganisation
          ? {
              includeFolderStats: true,
              prefetchFolders: shouldPrefetchFolders
                ? requestPrefetchFolders
                : undefined,
            }
          : {}),
      });
      // Refused: the rows on screen stay, and the next read takes them all.
      if (!response.ok) throw new Error("The chat list could not be read.");
      const page = (response.payload ?? {}) as SidebarChatPagePayload;
      const held = () => activeScopeKeyRef.current === scopeKey ? SIDEBAR_SCOPE_CACHE.get(scopeKey)?.sessions.length ?? 0 : 0;
      if (!whole || membershipChangedBeforeFetch || !page.nextCursor || held() <= SIDEBAR_PAGE) return { page, below: null };
      const below = await readRowsUpTo(gw, listRequest, page.nextCursor, () => held() - (page.sessions?.length ?? 0));
      if (!below) wholeReadScopeRef.current = null;
      return { page, below };
    };
    Promise.all([
      readRecent(),
      projectOrganisation || pinnedWithoutOrganisation
        ? readPinnedRows(gw, { ...agentScope, projectId, allProjects }, loadAllPinned)
        : Promise.resolve<SessionIndexListRow[] | null>([]),
    ]).then(
      ([{ page: recentPayload, below: belowRead }, pinnedRows]) => {
        if (fetchRef.current !== id || activeScopeKeyRef.current !== scopeKey) return;
        const visible = (rows: SessionIndexListRow[]) =>
          rows.filter((r) => rowVisible(r.sessionKey, r.agentId, r.chatKind));
        const mapRow = (r: SessionIndexListRow) => rowToSidebarSession(r, { sortByOperator });
        const refreshedHead = visible(recentPayload.sessions ?? []).map(mapRow);
        // A pinned row's time follows the rule of the list under it.
        const readPinned = pinnedRows
          ?.filter((r) => isSidebarAgentVisible(r.sessionKey, r.agentId))
          .map(mapRow) ?? pinnedRef.current;
        const membershipChanged = membershipChangedBeforeFetch;
        fetchedMembershipRevisionRef.current = folderMembershipRevision;
        const cachedScope = SIDEBAR_SCOPE_CACHE.get(scopeKey);
        const previous = cachedScope?.sessions ?? sessionsRef.current;
        const refreshedCursor = recentPayload.nextCursor ?? null;
        const below = membershipChanged || cachedScope === undefined
          ? []
          : belowRead
            ? visible(belowRead.rows).map(mapRow)
            : previous.length > SIDEBAR_PAGE ? rowsBelowHead(refreshedHead, refreshedCursor, previous) : [];
        const readSessions = mergeUniqueSidebarSessions(refreshedHead, below);
        const nextPageCursor = belowRead
          ? belowRead.nextCursor
          : below.length > 0 ? nextCursorRef.current : refreshedCursor;
        const nextHasMore = nextPageCursor !== null;
        const nextFolderStats = projectOrganisation
          ? Object.fromEntries((recentPayload.folderStats ?? []).flatMap((stats) => (
              allProjectFolders || stats.projectId === projectId
                ? [[
                    folderResultKey(stats),
                    { chatCount: stats.chatCount, unreadCount: stats.unreadCount },
                  ]]
                : []
            )))
          : {};
        const readFolderPages: Record<string, SidebarFolderPageSeed> = projectOrganisation && recentPayload.folderPages
          ? Object.fromEntries(
              recentPayload.folderPages.flatMap((page) => (
                allProjectFolders || page.projectId === projectId
                  ? [[
                      folderResultKey(page),
                      {
                        sessions: (page.sessions ?? [])
                          .filter((row) => rowVisible(row.sessionKey, row.agentId, row.chatKind))
                          .map(mapRow),
                        nextCursor: page.nextCursor ?? null,
                      },
                    ]]
                  : []
              )),
            )
          : projectOrganisation
            ? (cachedScope?.folderPages ?? prefetchedFolderPagesRef.current)
            : {};
        const { sessions: nextSessions, pinned: nextPinned, folderPages: nextFolderPages } =
          sinceReadRef.current.reduce<RowLists>(
            (lists, change) => change(lists),
            { sessions: readSessions, pinned: readPinned, folderPages: readFolderPages },
          );
        const cache = {
          sessions: nextSessions,
          pinned: nextPinned,
          hasMore: nextHasMore,
          nextCursor: nextPageCursor,
          folderStats: nextFolderStats,
          folderPages: nextFolderPages,
        };
        SIDEBAR_SCOPE_CACHE.set(scopeKey, cache);
        // A chat whose message asked for this read and still is not listed is
        // not in this view; its later messages are ignored until something
        // structural changes. Not in an unread-only view, where a chat joins
        // the list by becoming unread, which no structural event announces.
        if (!unreadOnly && outOfScopeRef.current.scope === scopeKey) {
          const listed = new Set([
            ...nextSessions.map((row) => row.key),
            ...nextPinned.map((row) => row.key),
            ...Object.values(nextFolderPages).flatMap((page) => page.sessions.map((row) => row.key)),
          ]);
          const now = Date.now();
          for (const key of askedFor) {
            if (!listed.has(key)) outOfScopeRef.current.keys.set(key, now);
          }
        }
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
        wholeReadScopeRef.current = null;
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
    allProjects,
    allProjectFolders,
    loadAllPinned,
    pinnedWithoutOrganisation,
    filterAgentId,
    folderMembershipRevision,
    folderRows,
    projectId,
    projectOrganisation,
    filterKey,
    scopeKey,
    scopeReady,
    folderResultKey,
    requestPrefetchFolders,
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
      allProjects,
      allProjectFolders,
      folder: null,
      includePinned: true,
      ...filterRequest,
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
        .filter((row) => rowVisible(row.sessionKey, row.agentId, row.chatKind))
        .map((row) => rowToSidebarSession(row, { sortByOperator }));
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
        folderPages: prefetchedFolderPagesRef.current,
      });
      setSessions(nextSessions);
      setNextCursor(nextPageCursor);
      setHasMore(nextHasMore);
    }).finally(() => {
      loadMoreInFlightRef.current = false;
      if (activeScopeKeyRef.current === requestScope) setLoadingMore(false);
    });
  }, [
    allProjectFolders,
    allProjects,
    filterAgentId,
    gw,
    projectId,
    scopeKey,
    scopeReady,
    filterKey,
  ]);

  // Opening a row is visibly read in the same interaction. The existing
  // surface-presence attach persists it server-side; this only avoids waiting
  // for the lightweight read event to return through the shared event stream.
  const markReadLocal = useCallback((sessionKey: string) => {
    const markRead = <Lists extends RowLists>(lists: Lists, remove: boolean): Lists => ({
      ...lists,
      sessions: markSidebarRowsRead(lists.sessions, sessionKey, remove),
      pinned: markSidebarRowsRead(lists.pinned, sessionKey, false),
      folderPages: markSidebarFolderSeedsRead(lists.folderPages, sessionKey, remove),
    });
    alsoOnAnswer((lists) => markRead(lists, unreadOnly));
    setSessions((rows) => markSidebarRowsRead(rows, sessionKey, unreadOnly));
    setPinned((rows) => markSidebarRowsRead(rows, sessionKey, false));
    const updateCache = (cacheKey: string, remove: boolean) => {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (cached) SIDEBAR_SCOPE_CACHE.set(cacheKey, markRead(cached, remove));
    };
    updateCache(scopeKey, unreadOnly);
    if (allScopeKey !== scopeKey) updateCache(allScopeKey, false);
  }, [allScopeKey, alsoOnAnswer, scopeKey, unreadOnly]);

  // A Mark all read made elsewhere: clear the rows its scope covered in the
  // live lists and in every cached scope, folder seeds included, so a refetch
  // that reuses the cache does not bring the marks back.
  const markReadScopeLocal = useCallback((scope: { projectId?: string; agentId?: string; kinds?: string[] }) => {
    const markRead = <Lists extends RowLists>(lists: Lists): Lists => ({
      ...lists,
      sessions: markSidebarRowsReadInScope(lists.sessions, scope),
      pinned: markSidebarRowsReadInScope(lists.pinned, scope),
      folderPages: markSidebarFolderSeedsReadInScope(lists.folderPages, scope),
    });
    alsoOnAnswer(markRead);
    setSessions((rows) => markSidebarRowsReadInScope(rows, scope));
    setPinned((rows) => markSidebarRowsReadInScope(rows, scope));
    for (const cacheKey of new Set([scopeKey, allScopeKey])) {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (cached) SIDEBAR_SCOPE_CACHE.set(cacheKey, markRead(cached));
    }
  }, [allScopeKey, alsoOnAnswer, scopeKey]);

  // Renames must reach folder rows too. Those come from cached folder pages
  // that doFetch deliberately reuses (only membership changes re-prefetch
  // them), so patch the title in place across live rows and every scope
  // cache; useSidebarFolderPages patches its own loaded pages the same way.
  const patchTitleLocal = useCallback((sessionKey: string, title: string | null) => {
    alsoOnAnswer((lists) => ({
      sessions: patchSidebarRowsTitle(lists.sessions, sessionKey, title),
      pinned: patchSidebarRowsTitle(lists.pinned, sessionKey, title),
      folderPages: patchSidebarFolderSeedsTitle(lists.folderPages, sessionKey, title),
    }));
    setSessions((rows) => patchSidebarRowsTitle(rows, sessionKey, title));
    setPinned((rows) => patchSidebarRowsTitle(rows, sessionKey, title));
    // The folder pages held here too: a rename no longer re-reads the list,
    // which used to refresh them from the patched cache.
    setPrefetchedFolderPages((pages) => patchSidebarFolderSeedsTitle(pages, sessionKey, title));
    patchSidebarScopeCacheTitles(sessionKey, title);
  }, [alsoOnAnswer]);

  const removeLocal = useCallback((sessionKeys: Iterable<string>) => {
    const removed = new Set(sessionKeys);
    if (removed.size === 0) return;
    const removeRows = (rows: SidebarSession[]) =>
      rows.some((row) => removed.has(row.key)) ? rows.filter((row) => !removed.has(row.key)) : rows;
    const remove = <Lists extends RowLists>(lists: Lists): Lists => ({
      ...lists,
      sessions: removeRows(lists.sessions),
      pinned: removeRows(lists.pinned),
      folderPages: removeSidebarFolderSeedRows(lists.folderPages, removed),
    });
    alsoOnAnswer(remove);
    setSessions((rows) => removeRows(rows));
    setPinned((rows) => removeRows(rows));
    // The folder pages held here too, or the next message in that folder would bring the chat back.
    setPrefetchedFolderPages((pages) => removeSidebarFolderSeedRows(pages, removed));
    for (const cacheKey of new Set([scopeKey, allScopeKey])) {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (cached) SIDEBAR_SCOPE_CACHE.set(cacheKey, remove(cached));
    }
  }, [allScopeKey, alsoOnAnswer, scopeKey]);

  // Under All projects a chat moved by an agent or another window keeps its
  // row in Recent and Pinned with the new project and leaves its old project's
  // cached folder page immediately, since an ordinary list read reuses folders.
  const patchProjectLocal = useCallback((sessionKey: string, nextProjectId: string) => {
    const patch = <Lists extends RowLists>(lists: Lists): Lists => ({
      ...lists,
      sessions: patchSidebarRowsProject(lists.sessions, sessionKey, nextProjectId),
      pinned: patchSidebarRowsProject(lists.pinned, sessionKey, nextProjectId),
      folderPages: removeMovedChatFromFolderSeeds(lists.folderPages, sessionKey, nextProjectId),
    });
    alsoOnAnswer(patch);
    setSessions((rows) => patchSidebarRowsProject(rows, sessionKey, nextProjectId));
    setPinned((rows) => patchSidebarRowsProject(rows, sessionKey, nextProjectId));
    setPrefetchedFolderPages((pages) => removeMovedChatFromFolderSeeds(pages, sessionKey, nextProjectId));
    for (const cacheKey of new Set([scopeKey, allScopeKey])) {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (cached) SIDEBAR_SCOPE_CACHE.set(cacheKey, patch(cached));
    }
  }, [allScopeKey, alsoOnAnswer, scopeKey]);

  // Initial fetch + refetch on runtime reconnect
  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status !== "connected") return;
      wholeReadScopeRef.current = null;
      doFetch();
    });
    return unsub;
  }, [gw, doFetch]);

  // Light polling so new chats appear without manual refresh, only while the
  // tab is shown: a hidden tab catches up on its next visible tick.
  useVisiblePolling(doFetch, true, SIDEBAR_POLL_INTERVAL);

  // The three ways an event reads again (sidebar-index-events.ts): the list
  // soon, the list on a slower throttle, or one row. Each is one throttled
  // task (lib/throttledTask.ts) that always calls the latest doFetch.
  const structuralRead = useMemo(() => createThrottledTask(
    () => latestDoFetchRef.current(),
    { windowMs: SIDEBAR_STRUCTURAL_COALESCE_MS, leading: false },
  ), []);
  const maybeNewRead = useMemo(() => createThrottledTask(
    () => latestDoFetchRef.current(),
    { windowMs: SIDEBAR_MAYBE_NEW_WINDOW_MS, leading: true },
  ), []);
  /** The rows to read again, each with whether a message is the reason. */
  const patchQueueRef = useRef<Map<string, boolean>>(new Map());
  const latestFlushRef = useRef<() => void>(() => {});
  const rowPatchRead = useMemo(() => createThrottledTask(
    () => latestFlushRef.current(),
    { windowMs: SIDEBAR_ROW_PATCH_COALESCE_MS, leading: false },
  ), []);
  useEffect(() => () => {
    structuralRead.cancel();
    maybeNewRead.cancel();
    rowPatchRead.cancel();
  }, [maybeNewRead, rowPatchRead, structuralRead]);

  const scheduleStructural = useCallback(() => {
    outOfScopeRef.current.keys.clear();
    structuralRead.request();
  }, [structuralRead]);

  const scheduleMaybeNew = useCallback((sessionKey?: string) => {
    if (sessionKey) awaitingListRef.current.add(sessionKey);
    maybeNewRead.request();
  }, [maybeNewRead]);

  /** `inView`: the chat belongs to this view, so a list without it may only be older than the row. */
  const applyFreshRow = useCallback((fresh: SidebarSession, inView: boolean, raisesPin: boolean) => {
    const heldInFolder = folderRows?.current?.held(fresh.key)
      ?? Object.values(prefetchedFolderPagesRef.current)
        .flatMap((page) => page.sessions)
        .find((row) => row.key === fresh.key);
    const folderUnreadMoved = heldInFolder !== undefined && heldInFolder.unread !== fresh.unread;
    const leftFolderProject = heldInFolder !== undefined
      && Boolean(fresh.projectId)
      && heldInFolder.projectId !== fresh.projectId;
    const inRecent = sessionsRef.current.some((row) => row.key === fresh.key);
    const insertIntoRecent = raisesPin && inView && fresh.isPinned && !inRecent;
    // A row below a folder's first page moves up into it, here as in the hook that holds it.
    const holdingFolders = folderRows?.current?.place(fresh) ?? [];
    const placed: PlacedRow = { fresh, raisesPin, insertIntoRecent, insertIntoFolders: inView ? holdingFolders : [] };
    // The answer on its way may have a row of Recent below its first page, and so not have it at all. A chat that left
    // the view, for another project say, is rightly missing from it.
    alsoOnAnswer((lists) => placeInLists(lists, { ...placed, insertIntoRecent: inView && (insertIntoRecent || inRecent) }, unreadOnly));
    setSessions((rows) => placeSidebarRow(rows, fresh, unreadOnly && !fresh.unread, insertIntoRecent));
    setPinned((rows) => placePinnedRow(rows, fresh, raisesPin));
    setPrefetchedFolderPages((pages) => placeSidebarFolderRow(pages, fresh, placed.insertIntoFolders).pages);
    const cached = SIDEBAR_SCOPE_CACHE.get(scopeKey);
    if (cached) SIDEBAR_SCOPE_CACHE.set(scopeKey, placeInLists(cached, placed, unreadOnly));
    // A foldered chat turning unread or read moves its folder's count, which
    // only the list read carries. One whose project changed also needs a list
    // read for its new place in Recent and updated folder counts.
    if (leftFolderProject) scheduleStructural();
    else if (folderUnreadMoved) scheduleMaybeNew();
  }, [alsoOnAnswer, folderRows, scheduleMaybeNew, scheduleStructural, scopeKey, unreadOnly]);

  const flushRowPatches = useCallback(() => {
    const queue = patchQueueRef.current;
    // Every row is read again once the connection is back.
    if (gw.status !== "connected") queue.clear();
    const next = [...queue].slice(0, SIDEBAR_ROW_PATCH_MAX);
    next.forEach(([key]) => queue.delete(key));
    if (queue.size > 0) rowPatchRead.request();
    const requestScope = scopeKey;
    for (const [sessionKey, forMessage] of next) {
      const last = rowReadsRef.current.get(sessionKey);
      // This read takes the place of one still under way, and so of the message that one was for.
      const read = { raisesPin: forMessage || last?.raisesPin === true };
      rowReadsRef.current.set(sessionKey, read);
      const isLatest = () => rowReadsRef.current.get(sessionKey) === read;
      // Pinned shows a chat the person never wrote in under My chats too.
      const orAnyones = () => pinnedRef.current.some((held) => held.key === sessionKey);
      void readSidebarRow(gw, sessionKey, { participated: filterParticipatedRef.current, orAnyones }).then(
        (row) => {
          if (!isLatest()) return;
          rowReadsRef.current.delete(sessionKey);
          if (activeScopeKeyRef.current !== requestScope) return;
          // Gone, archived or trashed since, or a pinned chat with no message yet: only the list tells which.
          if (!row) {
            scheduleStructural();
            return;
          }
          // Moved to another project: it is gone from this one, its folders included, which an ordinary list read reuses.
          if (!allProjects && row.projectId !== projectId) {
            removeLocal([sessionKey]);
            folderRows?.current?.remove(sessionKey);
            return;
          }
          const { kinds, unreadState, participated } = filterRequestRef.current;
          const fresh = rowToSidebarSession(row, { sortByOperator: participated === true });
          const inView =
            (!filterAgentId || row.agentId === filterAgentId)
            && rowVisible(row.sessionKey, row.agentId, row.chatKind)
            && (!kinds?.length || (typeof row.chatKind === "string" && kinds.includes(row.chatKind)))
            && (!participated || Boolean(row.lastOperatorAt))
            && (!unreadState || fresh.unread === (unreadState === "unread"));
          applyFreshRow(fresh, inView, read.raisesPin);
        },
        () => {
          if (isLatest()) rowReadsRef.current.delete(sessionKey);
          // With the connection gone every row is read again once it is back.
          if (gw.status !== "connected") return;
          // The first page alone would leave a row below it as it was. On the slower throttle, since each message asks
          // again while the row can't be read.
          wholeReadScopeRef.current = null;
          scheduleMaybeNew();
        },
      );
    }
  }, [allProjects, applyFreshRow, filterAgentId, folderRows, gw, projectId, removeLocal, rowPatchRead, rowVisible, scheduleMaybeNew, scheduleStructural, scopeKey]);
  latestFlushRef.current = flushRowPatches;

  const queueRowPatch = useCallback((sessionKey: string, forMessage: boolean) => {
    patchQueueRef.current.set(sessionKey, forMessage || patchQueueRef.current.get(sessionKey) === true);
    rowPatchRead.request();
  }, [rowPatchRead]);

  /** For a change made here, which its event would tell a moment later. */
  const rereadRow = useCallback((sessionKey: string) => queueRowPatch(sessionKey, false), [queueRowPatch]);

  const isLoaded = useCallback((sessionKey: string) => (
    sessionsRef.current.some((row) => row.key === sessionKey)
    || pinnedRef.current.some((row) => row.key === sessionKey)
    || Object.values(prefetchedFolderPagesRef.current).some((page) => page.sessions.some((row) => row.key === sessionKey))
    || folderRows?.current?.held(sessionKey) !== undefined
  ), [folderRows]);

  // Title and read events patch in place; a message updates its own row; only
  // a change to which chats are listed reads the list again.
  useOrchestrationEvents(useCallback((event) => {
    let patchedLocally = false;
    if (event.type === "session_index.updated") {
      const titlePatch = sidebarTitlePatchFromIndexEvent(event);
      if (titlePatch) {
        patchTitleLocal(titlePatch.sessionKey, titlePatch.title);
        patchedLocally = true;
      }
      const projectPatch = sidebarProjectPatchFromIndexEvent(event);
      if (projectPatch) {
        if (!allProjects && projectPatch.projectId !== projectId) {
          removeLocal([projectPatch.sessionKey]);
          folderRows?.current?.remove(projectPatch.sessionKey);
        } else if (allProjects) {
          patchProjectLocal(projectPatch.sessionKey, projectPatch.projectId);
        }
        patchedLocally = true;
      }
    }
    // A chat read anywhere (another window, a Sidekick panel) is read here at
    // once, including the cached folder rows a refetch does not reload.
    const readPatch = sidebarReadPatchFromIndexEvent(event);
    if (readPatch) {
      if ("sessionKey" in readPatch) markReadLocal(readPatch.sessionKey);
      else markReadScopeLocal(readPatch.scope);
      patchedLocally = true;
    }
    const verdict = sidebarIndexEventVerdict(event, {
      filterAgentId,
      kinds: filterRequestRef.current.kinds,
      participated: filterParticipatedRef.current,
      isLoaded,
      isKnownOutOfScope: (sessionKey) => {
        const at = outOfScopeRef.current.keys.get(sessionKey);
        if (at === undefined) return false;
        if (Date.now() - at < SIDEBAR_OUT_OF_SCOPE_TTL_MS) return true;
        outOfScopeRef.current.keys.delete(sessionKey);
        return false;
      },
      awaitsMessage: (sessionKey) => awaitsMessageRef.current.has(sessionKey),
      patchedLocally,
    });
    if (event.type === "session_index.updated" && event.entityId) {
      if (event.payload?.action === "operator_message") {
        outOfScopeRef.current.keys.delete(event.entityId);
        if (verdict.kind === "maybe-new") awaitsMessageRef.current.add(event.entityId);
      } else if (verdict.kind === "maybe-new" || verdict.kind === "patch-row") {
        // Its message is heard. One more read per write: a chat that read does not list either is outside this view.
        awaitsMessageRef.current.delete(event.entityId);
      }
    }
    switch (verdict.kind) {
      case "structural":
        scheduleStructural();
        if (verdict.sessionKey) queueRowPatch(verdict.sessionKey, !verdict.inPlace);
        return;
      case "maybe-new":
        scheduleMaybeNew(verdict.sessionKey);
        return;
      case "patch-row":
        queueRowPatch(verdict.sessionKey, !verdict.inPlace);
        return;
      case "patched":
        // A read moves the folders' unread counts, which only the list carries.
        if (event.type !== "session_index.updated" && projectOrganisation) scheduleMaybeNew();
        return;
      default:
        return;
    }
  }, [allProjects, filterAgentId, folderRows, isLoaded, markReadLocal, markReadScopeLocal, patchProjectLocal, patchTitleLocal, projectId, projectOrganisation, queueRowPatch, removeLocal, scheduleMaybeNew, scheduleStructural]));

  // Engram deliberately bypasses generic plugin hooks and their index events.
  // Its terminal runtime lifecycle event follows the native catalogue write.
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
    patchTitleLocal,
    removeLocal,
    rereadRow,
    refetch: doFetch,
  };
}
