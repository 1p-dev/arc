import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import Chat from "@/pages/Index";
import { RiderHeader } from "@/components/rider/RiderHeader";
import { RiderAgentBar, RiderChatBar } from "@/components/rider/RiderSubBars";
import { RiderChatList } from "@/components/rider/RiderChatList";
import { RiderFooter } from "@/components/rider/RiderFooter";
import { sessionTitle } from "@/components/session-helpers";
import { displayTitle, type SidebarSession } from "@/components/sidebar/recent-chats/session-rows";
import { useChatPinning } from "@/components/sidebar/recent-chats/useChatPinning";
import { useSidebarFolderPages } from "@/components/sidebar/recent-chats/useSidebarFolderPages";
import {
  mergeUniqueSidebarSessions,
  partitionOrganisedSidebarSessions,
} from "@/components/sidebar/recent-chats/session-rows";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import {
  aggregateFolderStats,
  chatFolderRef,
  orderedFolderRows,
  useAllProjectChatFolders,
  type ChatFolderRef,
} from "@/hooks/useChatFolders";
import { useSidebarSessions } from "@/components/sidebar/recent-chats/useSidebarSessions";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { useProject } from "@/contexts/ProjectContext";
import { usePresentation } from "@/contexts/PresentationContext";
import { useAgentUsage } from "@/hooks/useAgentUsage";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import {
  browserUrlForRiderRoute,
  parseRiderRoute,
  riderAgentPath,
  riderNewChatPath,
  riderPathForSessionKey,
  type RiderRoute,
} from "@/lib/chat-routes";
import { withPresentationSearch } from "@/lib/presentation";
import {
  readRiderPanelState,
  riderAgentChips,
  riderFontStack,
  riderHashWithPinned,
  riderRequestPanelClose,
  splitRiderChats,
  writeRiderPanelState,
  type RiderFont,
} from "@/lib/rider-panel";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { TaggedSessionRow } from "@/monitors/hooks";

const PANEL_ROOT: RiderRoute = { kind: "root" };

/**
 * The Easy Rider desktop side panel (planning/easy-rider/SIDEBAR.md).
 *
 * A page of its own -- `/rider`, `/rider/<agentId>`,
 * `/rider/<agentId>/<sessionId>` -- made for the companion's web view and
 * reached nowhere else in the site's navigation. Everything in it is the
 * site's: the agent picker, the project picker, the session index behind the
 * chat list and its pins, the agent usage store behind the header chips, and
 * the ordinary chat page below the sub-bar. The panel adds the chrome the
 * operator asked for and no gateway call of its own.
 *
 * The chat is NOT forked. `/rider/<agentId>/<sessionId>` reads back through
 * `parseChatRoute` as the chat route it is, so the chat page below resolves the
 * same session it would at `/chat/agent/<id>/aa/<uuid>`, and every URL it
 * rewrites for itself is rebased onto `/rider` by `withPresentationSearch` --
 * the panel's web view is allowed exactly one destination, its own page
 * (SIDEBAR.md, "Navigation policy"). That rebasing keys on the presentation
 * flag the companion sends, so a bare `/rider` visit in an ordinary browser
 * browses the panel but leaves it for `/chat/...` once a chat starts.
 */
export default function RiderPanel() {
  const location = useLocation();
  const navigate = useNavigate();
  const presentation = usePresentation();
  const surfaceKey = presentation.surface;
  const route = parseRiderRoute(location.pathname) ?? PANEL_ROOT;
  const routeAgentId = route.kind === "root" ? null : route.agentId;
  const openSessionKey = route.kind === "session" ? route.sessionKey : null;

  // ---------------------------------------------------------------------
  // Agents, ranked by the site's own recency algorithm
  // ---------------------------------------------------------------------
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const allAgents = useMemo(() => agentsData?.agents ?? [], [agentsData?.agents]);
  const { agents: projectAgents, ready: projectAgentsReady } = useProjectScopedAgentsState(allAgents);
  const agents = useMemo(() => filterChatCapableAgents(projectAgents), [projectAgents]);
  const agentsReady = !agentsLoading && projectAgentsReady;
  const { usage } = useAgentUsage();
  const currentAgent = agents.find((agent) => agent.id === routeAgentId);

  // ---------------------------------------------------------------------
  // The face this panel wears
  // ---------------------------------------------------------------------
  const [font, setFont] = useState<RiderFont>(() => readRiderPanelState(surfaceKey).font);
  const toggleFont = useCallback(() => {
    setFont((previous) => {
      const next: RiderFont = previous === "os" ? "inter" : "os";
      writeRiderPanelState(surfaceKey, { font: next });
      return next;
    });
  }, [surfaceKey]);
  const fontFamily = riderFontStack(presentation.env?.os, font);

  // ---------------------------------------------------------------------
  // Keeping the panel open, where the shell can see it
  // ---------------------------------------------------------------------
  // The panel hides itself when the person clicks away, which is right until
  // they are reading it beside something they are working in. The pin says
  // "stay", and the shell is what has to honour it -- so the page mirrors the
  // state into its own URL fragment, `#pinned` present or absent, and the
  // shells read it off the address they already watch. No bridge, no message
  // channel, and the same mechanism on both platforms.
  // Dialogs, menus and popovers are portalled to the body, outside this
  // page's own [data-presentation] root, so the panel's type scale never
  // reached them and a confirm dialog came up at phone size beside 13 px
  // text (operator, 2026-09-13: "the modals also appear to be huge fonts").
  // The same mark on the document root lets one stylesheet block reach every
  // portal while the panel is the document, and comes off with the page.
  useEffect(() => {
    if (!presentation.sidebar) return;
    const root = document.documentElement;
    const previous = root.getAttribute("data-presentation");
    root.setAttribute("data-presentation", "sidebar");
    return () => {
      if (previous === null) root.removeAttribute("data-presentation");
      else root.setAttribute("data-presentation", previous);
    };
  }, [presentation.sidebar]);

  const [panelPinned, setPanelPinned] = useState(() => readRiderPanelState(surfaceKey).pinned);
  const togglePanelPin = useCallback(() => {
    setPanelPinned((previous) => {
      const next = !previous;
      writeRiderPanelState(surfaceKey, { pinned: next });
      return next;
    });
  }, [surfaceKey]);

  // Stamped on every change AND on every navigation: `navigate` writes a URL
  // with no fragment on it, so moving between the chat list and a chat would
  // otherwise silently unpin the panel. `replaceState` rather than a router
  // navigation, because this is the window's state, not a place to go back to.
  useEffect(() => {
    const hash = riderHashWithPinned(window.location.hash, panelPinned);
    if (hash === window.location.hash) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  }, [panelPinned, location.pathname, location.search, location.hash]);

  // ---------------------------------------------------------------------
  // This agent's chats: the sidebar's own session-index hooks and its pins
  // ---------------------------------------------------------------------
  const { lastProjectId, projects, ready: projectScopeReady } = useProject();
  const scopeReady = projectScopeReady && agentsReady && routeAgentId !== null;

  // Folders, the site's own, across every project (operator, 2026-09-13:
  // "folders + pinned, we need the basics"). The panel has no project picker,
  // so it borrows the sidebar's "All projects" organisation: one tree holding
  // each project's folders, each named after its project where names clash.
  const { settings: siteSettings } = useSiteSettings();
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects]);
  const folders = useAllProjectChatFolders(siteSettings.userName, projectIds, scopeReady);
  const folderOwnerNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const folderRefForId = useCallback(
    (folderId: string): ChatFolderRef => chatFolderRef(folderId) ?? { projectId: lastProjectId, folderId },
    [lastProjectId],
  );
  const folderPrefetchFolders = useMemo(
    () => orderedFolderRows(folders.folders).slice(0, 10).map(({ folder }) => folderRefForId(folder.id)),
    [folderRefForId, folders.folders],
  );
  const folderIdsKey = useMemo(() => folders.folders.map((folder) => folder.id).join("\u0000"), [folders.folders]);
  const folderAssignmentsKey = useMemo(
    () => JSON.stringify(Object.entries(folders.assign).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
    [folders.assign],
  );
  const folderMembershipRef = useRef({ assignmentsKey: folderAssignmentsKey, folderIdsKey, revision: 0 });
  if (
    folderMembershipRef.current.assignmentsKey !== folderAssignmentsKey
    || folderMembershipRef.current.folderIdsKey !== folderIdsKey
  ) {
    folderMembershipRef.current = {
      assignmentsKey: folderAssignmentsKey,
      folderIdsKey,
      revision: folderMembershipRef.current.revision + 1,
    };
  }
  const folderMembershipRevision = folderMembershipRef.current.revision;
  const {
    sessions: recentSessions,
    pinned: serverPinnedSessions,
    loading,
    loadingMore,
    hasMore,
    folderStats: directFolderStats,
    prefetchedFolderPages,
    loadMore,
    refetch,
  } = useSidebarSessions(
    agentsReady ? agents : [],
    routeAgentId,
    lastProjectId,
    // Every project, not the one the browser last had open: the panel has
    // no project picker, and the operator's pinned chats live across projects
    // (2026-09-13: "i cant see my pinned chats in web panel"). The site's
    // sidebar scopes by project because it has the picker; here the agent is
    // the scope.
    true,
    // Every project's folders, organised: foldered chats leave Recent for
    // their folder, and the tree in the list shows them.
    true,
    true,
    false,
    scopeReady,
    folderMembershipRevision,
    folderPrefetchFolders,
    true,
  );
  const {
    folderSessions,
    folderPageStatus,
    ensureFolder,
    loadMoreFolder,
  } = useSidebarFolderPages({
    agents: agentsReady ? agents : [],
    filterAgentId: routeAgentId,
    projectId: lastProjectId,
    allProjects: true,
    allProjectFolders: true,
    unreadOnly: false,
    scopeReady,
    membershipRevision: folderMembershipRevision,
    prefetchedPages: prefetchedFolderPages,
    prefetching: loading,
    prefetchFolders: folderPrefetchFolders,
  });
  const sessions = useMemo(
    () => mergeUniqueSidebarSessions(recentSessions, folderSessions),
    [folderSessions, recentSessions],
  );
  const folderStats = useMemo(
    () => aggregateFolderStats(folders.folders, directFolderStats),
    [directFolderStats, folders.folders],
  );
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const availableSessionsRef = useRef(new Map<string, TaggedSessionRow>());
  const { effectivePinnedKeys, pinChats, unpinChats } = useChatPinning({
    serverPinnedSessions,
    sessions,
    // The panel has no drag-ordered pins; recency is the order here.
    pinnedOrder: [],
    availableSessionsRef,
    refetch,
    setBusyKeys,
  });
  // Both queries in one list: the dedicated pinned query is not limited to the
  // recent window, so a long-ago pin still shows. splitRiderChats drops the
  // rows the two have in common.
  const rows = useMemo<SidebarSession[]>(
    () => [...serverPinnedSessions, ...sessions],
    [serverPinnedSessions, sessions],
  );
  const availableSessionsByKey = useMemo(() => {
    const map = new Map<string, TaggedSessionRow>();
    for (const row of rows) if (!map.has(row.key)) map.set(row.key, row);
    return map;
  }, [rows]);
  // By ref, as the sidebar does: pinning only reads it inside a click handler.
  availableSessionsRef.current = availableSessionsByKey;
  // Pinned wins over a folder, and a folder wins over Recent, as on the site.
  const organised = useMemo(
    () => partitionOrganisedSidebarSessions(rows, effectivePinnedKeys, folders.folderOf, true),
    [effectivePinnedKeys, folders.folderOf, rows],
  );
  const sections = useMemo(
    () => ({ ...splitRiderChats(rows, effectivePinnedKeys), recent: organised.recent }),
    [organised.recent, rows, effectivePinnedKeys],
  );

  // ---------------------------------------------------------------------
  // Navigation, all of it inside the panel
  // ---------------------------------------------------------------------
  const go = useCallback(
    (target: string, replace = false) => {
      navigate(withPresentationSearch(target, location.search), { replace });
    },
    [navigate, location.search],
  );

  // `/rider` opens on what was last open, per surface. Until the agents have
  // loaded there is nothing to check a remembered id against, so the redirect
  // waits rather than guessing and bouncing.
  useEffect(() => {
    if (route.kind !== "root" || !agentsReady) return;
    const remembered = readRiderPanelState(surfaceKey);
    // Nothing remembered (or the agent has gone): the site's own recency
    // ranking picks, which is the same order the header's chips are in.
    const agentId = agents.find((agent) => agent.id === remembered.agentId)?.id
      ?? riderAgentChips(agents, usage, null, 1)[0]?.id;
    if (!agentId) return;
    const rememberedChat = remembered.sessionKey?.startsWith(`agent:${agentId}:`)
      ? riderPathForSessionKey(remembered.sessionKey)
      : null;
    go(rememberedChat ?? riderAgentPath(agentId), true);
  }, [route.kind, agentsReady, agents, usage, surfaceKey, go]);

  // Remember what is open so the next opening lands back on it.
  useEffect(() => {
    if (route.kind === "root") return;
    writeRiderPanelState(surfaceKey, {
      agentId: routeAgentId,
      sessionKey: openSessionKey,
    });
  }, [route.kind, routeAgentId, openSessionKey, surfaceKey]);

  const openInBrowser = useCallback(() => {
    window.open(browserUrlForRiderRoute(window.location.origin, route), "_blank");
  }, [route]);

  const openChat = useCallback(
    (sessionKey: string) => {
      const path = riderPathForSessionKey(sessionKey);
      // A chat the panel cannot address goes to the browser, which is where
      // every destination but this page goes anyway.
      if (!path) {
        window.open(`${window.location.origin}/chat/${sessionKey.replaceAll(":", "/")}`, "_blank");
        return;
      }
      go(path);
    },
    [go],
  );

  const togglePin = useCallback(
    (sessionKey: string, pinned: boolean) => {
      void (pinned ? unpinChats([sessionKey]) : pinChats([sessionKey]));
    },
    [pinChats, unpinChats],
  );

  const openRow = openSessionKey ? availableSessionsByKey.get(openSessionKey) : undefined;
  // `root` shows the list too, empty, for the one render before the redirect.
  const showChat = route.kind === "session" || route.kind === "newChat";
  const openTitle = openRow ? displayTitle(sessionTitle(openRow)) : "New chat";

  return (
    <SidebarCollapseProvider>
      <div
        data-presentation="sidebar"
        className="flex flex-col overflow-hidden border-l border-border bg-background text-foreground"
        style={{
          height: "100dvh",
          fontFamily,
          ["--mobile-fab-bottom" as string]: "1.5rem",
        }}
      >
        <RiderHeader
          agents={agents}
          usage={usage}
          currentAgentId={routeAgentId}
          onSelectAgent={(agentId) => go(riderAgentPath(agentId))}
          onOpenInBrowser={openInBrowser}
          font={font}
          onToggleFont={toggleFont}
          pinned={presentation.sidebar ? panelPinned : undefined}
          onTogglePin={presentation.sidebar ? togglePanelPin : undefined}
          onClose={presentation.sidebar ? riderRequestPanelClose : undefined}
        />
        {!showChat ? (
          <RiderAgentBar
            agent={currentAgent}
            agents={agents}
            onSelectAgent={(agentId) => go(riderAgentPath(agentId))}
          />
        ) : (
          <RiderChatBar
            title={openTitle}
            pinned={openSessionKey ? effectivePinnedKeys.has(openSessionKey) : false}
            pinBusy={!openSessionKey || busyKeys.has(openSessionKey)}
            onBack={() => go(riderAgentPath(routeAgentId ?? "main"))}
            onTogglePin={() => {
              if (openSessionKey) togglePin(openSessionKey, effectivePinnedKeys.has(openSessionKey));
            }}
          />
        )}
        <main
          data-sidebar-page-surface
          data-assist-surface="Chat"
          // The panel's type scale is scoped to the conversation and nothing
          // else (index.css, "The Easy Rider side panel's type scale"): the
          // header, the chat list and the footer are already at the desktop's
          // own size, and only the chat below came in at the web app's 16 px.
          // Marked here rather than on a wrapper of its own so the chat's
          // layout is untouched -- the list and the chat never show together.
          data-rider-chat={showChat ? "" : undefined}
          className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {!showChat ? (
            <RiderChatList
              folders={folders}
              rowsByFolder={organised.rowsByFolder}
              folderStats={folderStats}
              folderPages={folderPageStatus}
              onFolderVisible={ensureFolder}
              onLoadMoreFolder={loadMoreFolder}
              folderOwnerNames={folderOwnerNames}
              hasMore={hasMore}
              loadingMore={loadingMore}
              onLoadMore={loadMore}
              pinned={sections.pinned}
              recent={sections.recent}
              pinnedKeys={effectivePinnedKeys}
              busyKeys={busyKeys}
              activeKey={openSessionKey}
              loading={loading}
              onOpen={openChat}
              onTogglePin={togglePin}
            />
          ) : (
            <Chat />
          )}
        </main>
        {!showChat ? (
          <RiderFooter onNewChat={() => go(riderNewChatPath(routeAgentId))} />
        ) : null}
      </div>
    </SidebarCollapseProvider>
  );
}
