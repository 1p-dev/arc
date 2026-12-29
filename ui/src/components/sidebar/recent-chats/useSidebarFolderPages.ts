/** Per-folder pagination for the sidebar's folder tree. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { isUnreadOnlySidebarFilter, sidebarChatsListFilter, sidebarFilterScopeKey, type SidebarFilter } from "@/lib/sidebarFilter";
import { sidebarRowVisibility, SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS, SIDEBAR_HIDDEN_AGENTS, SIDEBAR_HIDDEN_KEY_FRAGMENTS } from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { chatFolderKey, chatFolderRef, type ChatFolderRef } from "@/hooks/useChatFolders";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { type FolderPageStatus } from "@/components/sidebar/recent-chats/FolderTree";
import { SIDEBAR_PAGE, type SidebarChatCursor, type SessionIndexListRow, type SidebarChatPagePayload, type SidebarFolderPageSeed, type SidebarReadPatch, type SidebarSession, markSidebarRowsRead, markSidebarRowsReadInScope, mergeUniqueSidebarSessions, patchSidebarRowsTitle, rowToSidebarSession, sidebarProjectPatchFromIndexEvent, sidebarReadPatchFromIndexEvent, sidebarTitlePatchFromIndexEvent } from "./session-rows";
import { readRowsUpTo } from "./sidebar-list-reads";
import { placeSidebarFolderRow, placeSidebarRow, rowsBelowHead } from "./sidebar-row-patch";
export type SidebarFolderPage = FolderPageStatus & {
  sessions: SidebarSession[];
  nextCursor: SidebarChatCursor | null;
};
/** What this hook offers the one that hears the messages (`useSidebarSessions`): the rows of every page loaded here. */
export interface SidebarFolderRows {
  held(sessionKey: string): SidebarSession | undefined;
  /** Puts a row read again in its place in each folder that holds it, and names those folders. */
  place(fresh: SidebarSession): string[];
  remove(sessionKey: string): void;
  /** Reads every loaded row again, but for the first pages that a whole list read brings along. False when some could not be read. */
  refresh(): Promise<boolean>;
}

/** How long after a refusal a folder may be asked again: while it is in view it asks as soon as it may. */
export const FOLDER_RETRY_MS = 5_000;

export const EMPTY_SIDEBAR_FOLDER_PAGES: Record<string, SidebarFolderPage> = {};

export function useSidebarFolderPages({
  agents,
  filterAgentId,
  projectId,
  allProjects,
  allProjectFolders,
  filter,
  scopeReady,
  membershipRevision,
  prefetchedPages,
  prefetching,
  prefetchFolders,
  rowsRef,
}: {
  agents: { id: string }[];
  filterAgentId: string | null | undefined;
  projectId: string;
  allProjects: boolean;
  allProjectFolders: boolean;
  filter: SidebarFilter;
  scopeReady: boolean;
  membershipRevision: number;
  prefetchedPages: Readonly<Record<string, SidebarFolderPageSeed>>;
  prefetching: boolean;
  prefetchFolders: readonly ChatFolderRef[];
  /** Filled with this hook's rows. */
  rowsRef?: MutableRefObject<SidebarFolderRows | null>;
}) {
  const gw = useContext(GatewayContext);
  const filterScopeKey = sidebarFilterScopeKey(filter);
  const unreadOnly = isUnreadOnlySidebarFilter(filter);
  const resolvedScopeKey = `${filterAgentId ?? ""}::${allProjects ? "all-projects" : projectId}::${
    allProjectFolders ? "all-folders" : "project-folders"
  }::${filterScopeKey}::${membershipRevision}`;
  const scopeKey = scopeReady ? resolvedScopeKey : "__pending__";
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
  const prefetchFolderKey = JSON.stringify(prefetchFolders);
  const prefetchFolderSet = useMemo(
    () => new Set(
      (JSON.parse(prefetchFolderKey) as ChatFolderRef[])
        .filter((folder) => allProjectFolders || folder.projectId === projectId)
        .map((folder) => allProjectFolders ? chatFolderKey(folder) : folder.folderId),
    ),
    [allProjectFolders, prefetchFolderKey, projectId],
  );

  useEffect(() => {
    if (activeScopeKeyRef.current !== scopeKey) return;
    const entries = Object.entries(prefetchedPages);
    if (entries.length === 0) return;
    const nextPages = { ...pagesRef.current };
    for (const [folderId, seed] of entries) {
      const current = nextPages[folderId];
      const below = current?.loaded && current.sessions.length > SIDEBAR_PAGE
        ? rowsBelowHead(seed.sessions, seed.nextCursor, current.sessions)
        : [];
      const sessions = [...seed.sessions, ...below];
      const nextCursor = below.length > 0 ? current.nextCursor : seed.nextCursor;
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

  const folderOf = useCallback((folderId: string): ChatFolderRef | null => {
    const parsedFolder = chatFolderRef(folderId);
    if (allProjectFolders) return parsedFolder;
    if (!parsedFolder) return { projectId, folderId };
    return parsedFolder.projectId === projectId ? parsedFolder : null;
  }, [allProjectFolders, projectId]);
  const listRequest = useCallback((folder: ChatFolderRef) => ({
    ...(filterAgentId ? { agentId: filterAgentId } : {}),
    projectId,
    allProjects,
    allProjectFolders,
    folder,
    ...sidebarChatsListFilter(filter),
    excludeAgentIds: SIDEBAR_HIDDEN_AGENTS,
    excludeSessionKeyContains: SIDEBAR_HIDDEN_KEY_FRAGMENTS,
    allowSessionKeyContains: SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  }), [allProjectFolders, allProjects, filterAgentId, filterScopeKey, projectId]);
  const toRows = useCallback((rows: SessionIndexListRow[]) => {
    const { kinds, participated } = sidebarChatsListFilter(filter);
    return rows
      .filter((row) => sidebarRowVisibility(kinds, participated)(row.sessionKey, row.agentId, row.chatKind))
      .map((row) => rowToSidebarSession(row, { sortByOperator: participated === true }));
  }, [filterScopeKey]);

  const requestPage = useCallback((folderId: string, append: boolean) => {
    const folder = folderOf(folderId);
    const current = pagesRef.current[folderId];
    if (
      !folder
      || !scopeReady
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

    void gw.request("sidebar.chats.list", {
      ...listRequest(folder),
      limit: SIDEBAR_PAGE,
      cursor: cursor ?? undefined,
    }).then(async (response) => {
      if (activeScopeKeyRef.current !== requestScope) return;
      if (!response.ok || !response.payload) {
        await new Promise((resolve) => setTimeout(resolve, FOLDER_RETRY_MS));
        throw new Error("The folder's chats could not be read.");
      }
      const payload = response.payload as SidebarChatPagePayload;
      const added = toRows(payload.sessions ?? []);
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
  }, [folderOf, gw, hasAgents, listRequest, prefetchFolderSet, prefetching, scopeKey, scopeReady, toRows]);

  const commitPages = useCallback((next: Record<string, SidebarFolderPage>) => {
    pagesRef.current = next;
    setScopedPages((state) => state.scopeKey === scopeKey ? { ...state, pages: next } : state);
  }, [scopeKey]);
  // What changed on screen while a folder is read again, in order: its answer may be older, so it is all done again on
  // that answer. Null while none is read.
  const sinceReadRef = useRef<Array<(rows: SidebarSession[]) => SidebarSession[]> | null>(null);
  const alsoOnAnswer = useCallback((change: (rows: SidebarSession[]) => SidebarSession[]) => {
    sinceReadRef.current?.push(change);
  }, []);
  const placeRow = useCallback((fresh: SidebarSession): string[] => {
    alsoOnAnswer((rows) => {
      const existing = rows.find((row) => row.key === fresh.key);
      const leftProject = existing !== undefined && Boolean(fresh.projectId) && existing.projectId !== fresh.projectId;
      return placeSidebarRow(rows, fresh, leftProject);
    });
    const result = placeSidebarFolderRow(pagesRef.current, fresh);
    if (result.held) commitPages(result.pages);
    return Object.keys(result.pages)
      .filter((folderId) => result.pages[folderId].sessions.some((row) => row.key === fresh.key));
  }, [alsoOnAnswer, commitPages]);
  const refreshRef = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++refreshRef.current;
    const current = () => refreshRef.current === id && activeScopeKeyRef.current === scopeKey;
    const stale = Object.entries(pagesRef.current)
      .filter(([folderId, page]) => page.loaded && (page.sessions.length > SIDEBAR_PAGE || !prefetchFolderSet.has(folderId)))
      .map(([folderId]) => folderId);
    let done = true;
    sinceReadRef.current = null;
    // One folder after the other: somebody may have opened many.
    for (const folderId of stale) {
      const folder = folderOf(folderId);
      if (!folder) continue;
      sinceReadRef.current = [];
      const wanted = () => current() ? Math.max(1, pagesRef.current[folderId]?.sessions.length ?? 0) : 0;
      const read = await readRowsUpTo(gw, listRequest(folder), undefined, wanted).catch(() => null);
      // A newer refresh has taken over, or the view has changed.
      if (!current()) return true;
      const changes = sinceReadRef.current ?? [];
      sinceReadRef.current = null;
      const page = pagesRef.current[folderId];
      if (!read) done = false;
      if (!read || !page) continue;
      const sessions = changes.reduce((rows, change) => change(rows), mergeUniqueSidebarSessions(toRows(read.rows)));
      commitPages({
        ...pagesRef.current,
        [folderId]: { ...page, sessions, nextCursor: read.nextCursor, hasMore: read.nextCursor !== null },
      });
    }
    return done;
  }, [commitPages, folderOf, gw, listRequest, prefetchFolderSet, scopeKey, toRows]);
  if (rowsRef) {
    rowsRef.current = {
      held: (sessionKey) => Object.values(pagesRef.current)
        .flatMap((page) => page.sessions)
        .find((row) => row.key === sessionKey),
      place: placeRow,
      remove: (sessionKey) => removeLocal([sessionKey]),
      refresh,
    };
  }

  const ensureFolder = useCallback(
    (folderId: string) => requestPage(folderId, false),
    [requestPage],
  );
  const loadMoreFolder = useCallback(
    (folderId: string) => requestPage(folderId, true),
    [requestPage],
  );
  const markReadLocal = useCallback((sessionKey: string) => {
    alsoOnAnswer((rows) => markSidebarRowsRead(rows, sessionKey, unreadOnly));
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
  }, [alsoOnAnswer, scopeKey, unreadOnly]);
  const markReadFromEvent = useCallback((patch: SidebarReadPatch) => {
    if ("sessionKey" in patch) {
      markReadLocal(patch.sessionKey);
      return;
    }
    alsoOnAnswer((rows) => markSidebarRowsReadInScope(rows, patch.scope));
    let changed = false;
    const nextPages: Record<string, SidebarFolderPage> = {};
    for (const [folderId, page] of Object.entries(pagesRef.current)) {
      const rows = markSidebarRowsReadInScope(page.sessions, patch.scope);
      if (rows !== page.sessions) changed = true;
      nextPages[folderId] = rows === page.sessions ? page : { ...page, sessions: rows };
    }
    if (!changed) return;
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey ? { ...state, pages: nextPages } : state);
  }, [alsoOnAnswer, markReadLocal, scopeKey]);
  const patchTitleLocal = useCallback((sessionKey: string, title: string | null) => {
    alsoOnAnswer((rows) => patchSidebarRowsTitle(rows, sessionKey, title));
    const currentPages = pagesRef.current;
    let changed = false;
    const nextPages: Record<string, SidebarFolderPage> = {};
    for (const [folderId, page] of Object.entries(currentPages)) {
      const sessions = patchSidebarRowsTitle(page.sessions, sessionKey, title);
      if (sessions !== page.sessions) changed = true;
      nextPages[folderId] = sessions === page.sessions ? page : { ...page, sessions };
    }
    if (!changed) return;
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [alsoOnAnswer, scopeKey]);

  const removeMovedLocal = useCallback((sessionKey: string, nextProjectId: string) => {
    alsoOnAnswer((rows) => rows.filter((row) => !(row.key === sessionKey && row.projectId !== nextProjectId)));
    let changed = false;
    const nextPages = Object.fromEntries(
      Object.entries(pagesRef.current).map(([folderId, page]) => {
        const sessions = page.sessions.filter(
          (row) => !(row.key === sessionKey && row.projectId !== nextProjectId),
        );
        if (sessions.length !== page.sessions.length) changed = true;
        return [folderId, sessions.length === page.sessions.length ? page : { ...page, sessions }];
      }),
    );
    if (!changed) return;
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [alsoOnAnswer, scopeKey]);

  // A loaded folder page is never refetched within its scope, so a rename made
  // anywhere (this client, the chat header, an agent, another browser) has to
  // be adopted in place from the index event stream.
  useOrchestrationEvents(useCallback((event) => {
    const titlePatch = sidebarTitlePatchFromIndexEvent(event);
    if (titlePatch) patchTitleLocal(titlePatch.sessionKey, titlePatch.title);
    // Likewise a read: a chat opened in another window or in a Sidekick panel
    // is read here too, and the loaded folder rows would otherwise stay marked.
    const readPatch = sidebarReadPatchFromIndexEvent(event);
    if (readPatch) markReadFromEvent(readPatch);
    // Likewise a move to another project: folders belong to one project, so the
    // chat leaves its old folder page immediately.
    const projectPatch = sidebarProjectPatchFromIndexEvent(event);
    if (projectPatch) removeMovedLocal(projectPatch.sessionKey, projectPatch.projectId);
  }, [patchTitleLocal, markReadFromEvent, removeMovedLocal]));

  const removeLocal = useCallback((sessionKeys: Iterable<string>) => {
    const removed = new Set(sessionKeys);
    if (removed.size === 0) return;
    alsoOnAnswer((rows) => rows.filter((row) => !removed.has(row.key)));
    let changed = false;
    const nextPages = Object.fromEntries(
      Object.entries(pagesRef.current).map(([folderId, page]) => {
        const sessions = page.sessions.filter((row) => !removed.has(row.key));
        if (sessions.length !== page.sessions.length) changed = true;
        return [folderId, sessions.length === page.sessions.length ? page : { ...page, sessions }];
      }),
    );
    if (!changed) return;
    pagesRef.current = nextPages;
    setScopedPages((state) => state.scopeKey === scopeKey
      ? { ...state, pages: nextPages }
      : state);
  }, [alsoOnAnswer, scopeKey]);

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
    patchTitleLocal,
    removeLocal,
  };
}
