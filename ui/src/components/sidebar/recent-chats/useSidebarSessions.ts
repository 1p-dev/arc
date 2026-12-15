/** Fetches and paginates the sidebar's chat list for the current scope. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Folder } from "lucide-react";
import { isSidebarAgentVisible, sidebarRowVisibility, SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS, SIDEBAR_HIDDEN_AGENTS, SIDEBAR_HIDDEN_KEY_FRAGMENTS, isEngramTerminalSessionChange } from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { isUnreadOnlySidebarFilter, sidebarChatsListFilter, sidebarFilterScopeKey, type SidebarFilter } from "@/lib/sidebarFilter";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { chatFolderKey, type ChatFolderRef, type ChatFolderStats } from "@/hooks/useChatFolders";
import { PINNED_FETCH_LIMIT, PINNED_FETCH_MAX, SIDEBAR_PAGE, SIDEBAR_POLL_INTERVAL, SIDEBAR_SCOPE_CACHE, type SessionIndexListRow, type SidebarChatCursor, type SidebarChatPagePayload, type SidebarFolderPageSeed, type SidebarSession, markSidebarFolderSeedsRead, markSidebarFolderSeedsReadInScope, markSidebarRowsRead, markSidebarRowsReadInScope, patchSidebarFolderSeedsTitle, patchSidebarRowsTitle, patchSidebarScopeCacheTitles, removeSidebarFolderSeedRows, rowToSidebarSession, sidebarReadPatchFromIndexEvent, sidebarScopeSeed, sidebarTitlePatchFromIndexEvent } from "./session-rows";
import { sidebarIndexEventVerdict } from "./sidebar-index-events";
import { placeSidebarFolderRow, placeSidebarRow, raisePinnedRow } from "./sidebar-row-patch";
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
/** More changed chats than this in one gathering: one list read is cheaper. */
const SIDEBAR_ROW_PATCH_MAX = 12;
/** How long a chat a list read showed is not in this view stays ignored.
 *  Short, because a chat whose message here was bookkeeping (which moves no
 *  list) would otherwise be ignored when its real messages come. */
const SIDEBAR_OUT_OF_SCOPE_TTL_MS = 60_000;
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
  // Chats a list read since the last structural change showed are not in this
  // scope, so their messages are ignored (sidebar-index-events.ts). Reset on a
  // scope switch and on every structural change.
  const outOfScopeRef = useRef<{ scope: string; keys: Map<string, number> }>({ scope: scopeKey, keys: new Map() });
  if (outOfScopeRef.current.scope !== scopeKey) outOfScopeRef.current = { scope: scopeKey, keys: new Map() };
  const awaitingListRef = useRef<Set<string>>(new Set());
  const filterKindsRef = useRef(filterRequest.kinds);
  filterKindsRef.current = filterRequest.kinds;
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
    if (!hasAgents || gw.status !== "connected") {
      setSessions([]); setPinned([]); setLoading(false); return;
    }
    if (inFlightRef.current) { pendingRef.current = true; return; }
    inFlightRef.current = true;
    // The chats whose messages asked for this read (sidebar-index-events.ts).
    const askedFor = [...awaitingListRef.current];
    awaitingListRef.current.clear();
    const id = ++fetchRef.current;
    setLoading(true);
    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    const pinnedProjectScope = allProjects ? {} : { projectId };
    const cachedBeforeFetch = SIDEBAR_SCOPE_CACHE.get(scopeKey);
    const membershipChangedBeforeFetch =
      fetchedMembershipRevisionRef.current !== folderMembershipRevision;
    const shouldPrefetchFolders = projectOrganisation && (
      membershipChangedBeforeFetch
      || cachedBeforeFetch === undefined
      || requestPrefetchFolders.some(
        (folder) => cachedBeforeFetch.folderPages[folderResultKey(folder)] === undefined,
      )
    );
    // Pinned is every chat the operator pinned in this scope, whatever its
    // key looks like: no key-shape hiding. The chat list lifts that hiding
    // under a kind filter (the default "Chats" is one), so it shows chats with
    // `:cron:` or `:subagent:` keys; hidden from Pinned, such a chat vanished
    // from the sidebar the moment it was pinned (#766). Hidden agents stay out.
    const fetchPinned = async () => {
      const sessions: SessionIndexListRow[] = [];
      let offset = 0;
      while (true) {
        const response = await gw.request("session_index.list", {
          ...agentScope,
          ...pinnedProjectScope,
          isPinned: true,
          isArchived: false,
          limit: PINNED_FETCH_LIMIT,
          offset,
          orderBy: "updatedAt",
          order: "desc",
          micro: true,
          includeTotal: false,
          excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
        });
        if (!response.ok || !response.payload) return response;
        const page = (response.payload as { sessions?: SessionIndexListRow[] }).sessions ?? [];
        sessions.push(...page);
        if (
          !loadAllPinned
          || page.length < PINNED_FETCH_LIMIT
          // Every project's pins arrive through this one serial pager in All
          // projects, and it re-runs on each poll, reconnect and session-index
          // event. Expanded pins are a browsing aid, not an export: stop at a
          // sane ceiling rather than walking an instance-wide pin list.
          || sessions.length >= PINNED_FETCH_MAX
        ) {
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
        projectId,
        allProjects,
        allProjectFolders,
        folder: null,
        includePinned: true,
        ...filterRequest,
        limit: SIDEBAR_PAGE,
        ...(projectOrganisation
          ? {
              includeFolderStats: true,
              prefetchFolders: shouldPrefetchFolders
                ? requestPrefetchFolders
                : undefined,
            }
          : {}),
        excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
        excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
        allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
      }),
      projectOrganisation || pinnedWithoutOrganisation
        ? fetchPinned()
        : Promise.resolve({ ok: true, payload: { sessions: [] } }),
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
          rows.filter((r) => rowVisible(r.sessionKey, r.agentId, r.chatKind));
        const mapRow = (r: SessionIndexListRow) => rowToSidebarSession(r, { sortByOperator });
        const refreshedHead = visible(recentRows).map(mapRow);
        const nextPinned = pinnedRows
          .filter((r) => isSidebarAgentVisible(r.sessionKey, r.agentId))
          .map((r) => rowToSidebarSession(r));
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
        const nextFolderPages = projectOrganisation && recentPayload.folderPages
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
    allProjectFolders,
    allProjects,
    filterAgentId,
    gw,
    prefetchedFolderPages,
    projectId,
    scopeKey,
    scopeReady,
    filterKey,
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

  // A Mark all read made elsewhere: clear the rows its scope covered in the
  // live lists and in every cached scope, folder seeds included, so a refetch
  // that reuses the cache does not bring the marks back.
  const markReadScopeLocal = useCallback((scope: { projectId?: string; agentId?: string; kinds?: string[] }) => {
    setSessions((rows) => markSidebarRowsReadInScope(rows, scope));
    setPinned((rows) => markSidebarRowsReadInScope(rows, scope));
    for (const cacheKey of new Set([scopeKey, allScopeKey])) {
      const cached = SIDEBAR_SCOPE_CACHE.get(cacheKey);
      if (!cached) continue;
      SIDEBAR_SCOPE_CACHE.set(cacheKey, {
        ...cached,
        sessions: markSidebarRowsReadInScope(cached.sessions, scope),
        pinned: markSidebarRowsReadInScope(cached.pinned, scope),
        folderPages: markSidebarFolderSeedsReadInScope(cached.folderPages, scope),
      });
    }
  }, [allScopeKey, scopeKey]);

  // Renames must reach folder rows too. Those come from cached folder pages
  // that doFetch deliberately reuses (only membership changes re-prefetch
  // them), so patch the title in place across live rows and every scope
  // cache; useSidebarFolderPages patches its own loaded pages the same way.
  const patchTitleLocal = useCallback((sessionKey: string, title: string | null) => {
    setSessions((rows) => patchSidebarRowsTitle(rows, sessionKey, title));
    setPinned((rows) => patchSidebarRowsTitle(rows, sessionKey, title));
    // The folder pages held here too: a rename no longer re-reads the list,
    // which used to refresh them from the patched cache.
    setPrefetchedFolderPages((pages) => patchSidebarFolderSeedsTitle(pages, sessionKey, title));
    patchSidebarScopeCacheTitles(sessionKey, title);
  }, []);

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

  // Initial fetch + refetch on runtime reconnect
  useEffect(() => {
    doFetch();
    const unsub = gw.onStatus((status) => {
      if (status === "connected") doFetch();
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
  const patchQueueRef = useRef<Set<string>>(new Set());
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

  const applyFreshRow = useCallback((fresh: SidebarSession, insertIntoRecent = false) => {
    const drop = unreadOnly && !fresh.unread;
    const heldInFolder = Object.values(prefetchedFolderPagesRef.current)
      .flatMap((page) => page.sessions)
      .find((row) => row.key === fresh.key);
    const folderUnreadMoved = heldInFolder !== undefined && heldInFolder.unread !== fresh.unread;
    setSessions((rows) => placeSidebarRow(rows, fresh, drop, insertIntoRecent));
    setPinned((rows) => raisePinnedRow(rows, fresh));
    setPrefetchedFolderPages((pages) => placeSidebarFolderRow(pages, fresh).pages);
    const cached = SIDEBAR_SCOPE_CACHE.get(scopeKey);
    if (cached) {
      SIDEBAR_SCOPE_CACHE.set(scopeKey, {
        ...cached,
        sessions: placeSidebarRow(cached.sessions, fresh, drop, insertIntoRecent),
        pinned: raisePinnedRow(cached.pinned, fresh),
        folderPages: placeSidebarFolderRow(cached.folderPages, fresh).pages,
      });
    }
    // A foldered chat turning unread or read moves its folder's count, which
    // only the list read carries.
    if (folderUnreadMoved) scheduleMaybeNew();
  }, [scheduleMaybeNew, scopeKey, unreadOnly]);

  const flushRowPatches = useCallback(() => {
    const keys = [...patchQueueRef.current];
    patchQueueRef.current.clear();
    if (keys.length === 0 || gw.status !== "connected") return;
    if (keys.length > SIDEBAR_ROW_PATCH_MAX) {
      latestDoFetchRef.current();
      return;
    }
    const requestScope = scopeKey;
    for (const sessionKey of keys) {
      void gw.request("session_index.get", { sessionKey }).then(
        (response) => {
          if (activeScopeKeyRef.current !== requestScope) return;
          const row = response.ok
            ? ((response.payload as { session?: (SessionIndexListRow & { isArchived?: boolean; trashed?: boolean }) | null })?.session ?? null)
            : null;
          // Gone, archived or trashed since: that changes the list itself.
          if (!row || row.isArchived || row.trashed) {
            scheduleStructural();
            return;
          }
          const matchesKinds =
            !filterKindsRef.current?.length
            || (typeof row.chatKind === "string" && filterKindsRef.current.includes(row.chatKind));
          const insertPinnedIntoRecent =
            row.isPinned === true
            && !sessionsRef.current.some((held) => held.key === row.sessionKey)
            && (allProjects || row.projectId === projectId)
            && (!filterAgentId || row.agentId === filterAgentId)
            && rowVisible(row.sessionKey, row.agentId, row.chatKind)
            && matchesKinds
            && (!filterParticipatedRef.current || Boolean(row.lastOperatorAt));
          applyFreshRow(
            rowToSidebarSession(row, { sortByOperator: filterParticipatedRef.current }),
            insertPinnedIntoRecent,
          );
        },
        () => scheduleStructural(),
      );
    }
  }, [allProjects, applyFreshRow, filterAgentId, gw, projectId, rowVisible, scheduleStructural, scopeKey]);
  latestFlushRef.current = flushRowPatches;

  const queueRowPatch = useCallback((sessionKey: string) => {
    patchQueueRef.current.add(sessionKey);
    rowPatchRead.request();
  }, [rowPatchRead]);

  const isLoaded = useCallback((sessionKey: string) => (
    sessionsRef.current.some((row) => row.key === sessionKey)
    || pinnedRef.current.some((row) => row.key === sessionKey)
    || Object.values(prefetchedFolderPagesRef.current).some((page) => page.sessions.some((row) => row.key === sessionKey))
  ), []);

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
      kinds: filterKindsRef.current,
      participated: filterParticipatedRef.current,
      isLoaded,
      isKnownOutOfScope: (sessionKey) => {
        const at = outOfScopeRef.current.keys.get(sessionKey);
        if (at === undefined) return false;
        if (Date.now() - at < SIDEBAR_OUT_OF_SCOPE_TTL_MS) return true;
        outOfScopeRef.current.keys.delete(sessionKey);
        return false;
      },
      patchedLocally,
    });
    if (
      event.type === "session_index.updated" &&
      event.payload?.action === "operator_message" &&
      event.entityId
    ) {
      outOfScopeRef.current.keys.delete(event.entityId);
    }
    switch (verdict.kind) {
      case "structural":
        scheduleStructural();
        return;
      case "maybe-new":
        scheduleMaybeNew(verdict.sessionKey);
        return;
      case "patch-row":
        queueRowPatch(verdict.sessionKey);
        return;
      case "patched":
        // A read moves the folders' unread counts, which only the list carries.
        if (event.type !== "session_index.updated" && projectOrganisation) scheduleMaybeNew();
        return;
      default:
        return;
    }
  }, [filterAgentId, isLoaded, markReadLocal, markReadScopeLocal, patchTitleLocal, projectOrganisation, queueRowPatch, scheduleMaybeNew, scheduleStructural]));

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
    refetch: doFetch,
  };
}
