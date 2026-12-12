/** Per-folder pagination for the sidebar's folder tree. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isUnreadOnlySidebarFilter, sidebarChatsListFilter, sidebarFilterScopeKey, type SidebarFilter } from "@/lib/sidebarFilter";
import { sidebarRowVisibility, SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS, SIDEBAR_HIDDEN_AGENTS, SIDEBAR_HIDDEN_KEY_FRAGMENTS } from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { chatFolderKey, chatFolderRef, type ChatFolderRef } from "@/hooks/useChatFolders";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { type FolderPageStatus } from "@/components/sidebar/recent-chats/FolderTree";
import { SIDEBAR_PAGE, type SidebarChatCursor, type SidebarChatPagePayload, type SidebarFolderPageSeed, type SidebarReadPatch, type SidebarSession, markSidebarRowsRead, markSidebarRowsReadInScope, patchSidebarRowsTitle, rowToSidebarSession, sidebarReadPatchFromIndexEvent, sidebarTitlePatchFromIndexEvent } from "./session-rows";
export type SidebarFolderPage = FolderPageStatus & {
  sessions: SidebarSession[];
  nextCursor: SidebarChatCursor | null;
};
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
    const parsedFolder = chatFolderRef(folderId);
    const folder = allProjectFolders
      ? parsedFolder
      : parsedFolder
        ? parsedFolder.projectId === projectId ? parsedFolder : null
        : { projectId, folderId };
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

    const agentScope = filterAgentId ? { agentId: filterAgentId } : {};
    void gw.request("sidebar.chats.list", {
      ...agentScope,
      projectId,
      allProjects,
      allProjectFolders,
      folder,
      ...sidebarChatsListFilter(filter),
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
      const listFilter = sidebarChatsListFilter(filter);
      const sortByOperator = listFilter.participated === true;
      const added = (payload.sessions ?? [])
        .filter((row) => sidebarRowVisibility(listFilter.kinds, listFilter.participated)(row.sessionKey, row.agentId, row.chatKind))
        .map((row) => rowToSidebarSession(row, { sortByOperator }));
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
    allProjectFolders,
    allProjects,
    projectId,
    prefetchFolderSet,
    prefetching,
    scopeKey,
    scopeReady,
    filterScopeKey,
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
  const markReadFromEvent = useCallback((patch: SidebarReadPatch) => {
    if ("sessionKey" in patch) {
      markReadLocal(patch.sessionKey);
      return;
    }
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
  }, [markReadLocal, scopeKey]);
  const patchTitleLocal = useCallback((sessionKey: string, title: string | null) => {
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
  }, [scopeKey]);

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
  }, [patchTitleLocal, markReadFromEvent]));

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
    patchTitleLocal,
    removeLocal,
  };
}
