import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ChatOpenerContext } from "@/contexts/ChatOpenerContext";
import { finishSidebarNavigation } from "@/lib/sidebar-navigation";

import Chat from "@/pages/Index";
import { SidekickHeader } from "@/components/sidekick/SidekickHeader";
import { SidekickAgentBar, SidekickChatBar } from "@/components/sidekick/SidekickSubBars";
import { NEW_CHAT_NEEDS_PROJECT, SidekickFooter } from "@/components/sidekick/SidekickFooter";
import { ChatHeaderControls } from "@/components/assistant-ui/thread/ChatHeaderControls";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { displayTitle } from "@/components/sidebar/recent-chats/session-rows";
import { SidebarRecentChats } from "@/components/sidebar/recent-chats/SidebarRecentChats";
import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { usePresentation, usePresentationSearch } from "@/contexts/PresentationContext";
import { useProject } from "@/contexts/ProjectContext";
import { useAgentUsage } from "@/hooks/useAgentUsage";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import {
  browserUrlForSidekickRoute,
  parseSidekickRoute,
  sidekickAgentPath,
  sidekickNewChatPath,
  sidekickPathForSessionKey,
  type SidekickRoute,
} from "@/lib/chat-routes";
import { isLegacySidekickHost, withPresentationSearch } from "@/lib/presentation";
import { isFramedSidekickPanel, sidekickRequestFrameClose } from "@/lib/sidekick-frame";
import {
  readSidekickPanelState,
  sidekickAgentChips,
  sidekickFontStack,
  sidekickHashWithPinned,
  sidekickRequestPanelClose,
  writeSidekickPanelState,
  type SidekickFont,
} from "@/lib/sidekick-panel";
import { useAgentsMonitor } from "@/monitors/hooks";

const PANEL_ROOT: SidekickRoute = { kind: "root" };

/**
 * The Sidekick desktop side panel (private-repo/1p/plans/sidekick/sections/24-side-panel.md).
 *
 * A page of its own -- `/sidekick`, `/sidekick/<agentId>`,
 * `/sidekick/<agentId>/<sessionId>` -- made for the companion's web view and
 * reached nowhere else in the site's navigation. Everything in it is the
 * site's: the agent picker, the project picker, the session index behind the
 * chat list and its pins, the agent usage store behind the header chips, and
 * the ordinary chat page below the sub-bar. The panel adds the chrome the
 * operator asked for and no gateway call of its own.
 *
 * The chat is NOT forked. `/sidekick/<agentId>/<sessionId>` reads back through
 * `parseChatRoute` as the chat route it is, so the chat page below resolves the
 * same session it would at `/chat/agent/<id>/aa/<uuid>`, and every URL it
 * rewrites for itself is rebased onto `/sidekick` by `withPresentationSearch` --
 * the panel's web view is allowed exactly one destination, its own page
 * (SIDEBAR.md, "Navigation policy"). That rebasing keys on the presentation
 * flag the companion sends, so a bare `/sidekick` visit in an ordinary browser
 * browses the panel but leaves it for `/chat/...` once a chat starts.
 */
export default function SidekickPanel() {
  const location = useLocation();
  const navigate = useNavigate();
  const presentation = usePresentation();
  // Inside the Sidekick extension's side panel no shell owns the window: the
  // close goes to the extension by message, and the pin is left out, because a
  // browser's side panel never closes by itself for a pin to hold open.
  const framedByExtension = isFramedSidekickPanel(presentation);
  // An Easy Rider extension reads only its own message family (lib/sidekick-frame.ts).
  const legacyHost = isLegacySidekickHost(usePresentationSearch());
  const surfaceKey = presentation.surface;
  const route = parseSidekickRoute(location.pathname) ?? PANEL_ROOT;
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
  // A new chat belongs to one project (SidekickFooter, NEW_CHAT_NEEDS_PROJECT).
  const { allProjects, setAllProjects } = useProject();

  // A blank chat drops the shared scope out of "All projects" into the last
  // project, because the chat it starts has to belong to one (ProjectContext,
  // private-repo/1p/plans/projects/sections/05-all-projects-mode.md), and the site leaves it there.
  // The panel puts it back as the blank chat is left: the person chose every
  // project, and coming back to one project's list, often empty for this
  // agent, read as a broken page (operator, 2026-09-13: "if it's all
  // projects, it should just show all chats from all projects anyway
  // right?"). What the scope was is read from the render before the blank
  // chat, since the context has already moved by the time the route says so.
  const scopeBeforeBlankRef = useRef(allProjects);
  const cameFromAllProjectsRef = useRef<boolean | null>(null);
  const previousRouteKindRef = useRef<SidekickRoute["kind"] | null>(null);
  useEffect(() => {
    if (route.kind !== "newChat") scopeBeforeBlankRef.current = allProjects;
  }, [allProjects, route.kind]);
  useEffect(() => {
    const was = previousRouteKindRef.current;
    previousRouteKindRef.current = route.kind;
    if (route.kind === "newChat" && was !== "newChat") {
      cameFromAllProjectsRef.current = scopeBeforeBlankRef.current;
      return;
    }
    if (route.kind !== "newChat" && was === "newChat") {
      if (cameFromAllProjectsRef.current) setAllProjects(true);
      cameFromAllProjectsRef.current = null;
    }
  }, [route.kind, setAllProjects]);
  const currentAgent = agents.find((agent) => agent.id === routeAgentId);

  // ---------------------------------------------------------------------
  // The face this panel wears
  // ---------------------------------------------------------------------
  const [font, setFont] = useState<SidekickFont>(() => readSidekickPanelState(surfaceKey).font);
  const toggleFont = useCallback(() => {
    setFont((previous) => {
      const next: SidekickFont = previous === "os" ? "inter" : "os";
      writeSidekickPanelState(surfaceKey, { font: next });
      return next;
    });
  }, [surfaceKey]);
  const fontFamily = sidekickFontStack(presentation.env?.os, font);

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

  // The panel's face, for everything it portals to the body: menus, popovers,
  // sheets and dialogs sit outside the panel's root and so inherited the
  // site's font rather than the panel's (operator, 2026-09-13: "it all seems
  // very webby ... in those pop up panels"). index.css reads the variable
  // under the same root stamp.
  useEffect(() => {
    if (!presentation.sidebar) return;
    const root = document.documentElement;
    root.style.setProperty("--sidekick-font", fontFamily);
    return () => {
      root.style.removeProperty("--sidekick-font");
    };
  }, [presentation.sidebar, fontFamily]);

  const [panelPinned, setPanelPinned] = useState(() => readSidekickPanelState(surfaceKey).pinned);
  const togglePanelPin = useCallback(() => {
    setPanelPinned((previous) => {
      const next = !previous;
      writeSidekickPanelState(surfaceKey, { pinned: next });
      return next;
    });
  }, [surfaceKey]);

  // Stamped on every change AND on every navigation: `navigate` writes a URL
  // with no fragment on it, so moving between the chat list and a chat would
  // otherwise silently unpin the panel. `replaceState` rather than a router
  // navigation, because this is the window's state, not a place to go back to.
  useEffect(() => {
    const hash = sidekickHashWithPinned(window.location.hash, panelPinned);
    if (hash === window.location.hash) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  }, [panelPinned, location.pathname, location.search, location.hash]);

  // ---------------------------------------------------------------------
  // The open chat's row: its title for the bar above it
  // ---------------------------------------------------------------------
  // The list below is the sidebar's own (SidebarRecentChats), so the panel
  // holds no rows of its own any more; the one it still needs is the open
  // chat's, and that comes from the session index cache the chat header
  // reads too (ChatHeaderControls, which the bar carries for the rest).
  const openRow = useSessionIndexEntry(openSessionKey);

  // ---------------------------------------------------------------------
  // Navigation, all of it inside the panel
  // ---------------------------------------------------------------------
  const go = useCallback(
    (target: string, replace = false) => {
      navigate(withPresentationSearch(target, location.search), { replace });
    },
    [navigate, location.search],
  );

  // `/sidekick` opens on what was last open, per surface. Until the agents have
  // loaded there is nothing to check a remembered id against, so the redirect
  // waits rather than guessing and bouncing.
  useEffect(() => {
    if (route.kind !== "root" || !agentsReady) return;
    const remembered = readSidekickPanelState(surfaceKey);
    // Nothing remembered (or the agent has gone): the site's own recency
    // ranking picks, which is the same order the header's chips are in.
    const agentId = agents.find((agent) => agent.id === remembered.agentId)?.id
      ?? sidekickAgentChips(agents, usage, null, 1)[0]?.id;
    if (!agentId) return;
    const rememberedChat = remembered.sessionKey?.startsWith(`agent:${agentId}:`)
      ? sidekickPathForSessionKey(remembered.sessionKey)
      : null;
    go(rememberedChat ?? sidekickAgentPath(agentId), true);
  }, [route.kind, agentsReady, agents, usage, surfaceKey, go]);

  // An agent the route names but the scope no longer has: the agents are
  // the project's (useProjectScopedAgentsState), so a project change, or a
  // blank chat moving the scope to one project, can leave the route on an
  // agent with no bar, no list and no chat behind it. The list then waited
  // for an agent that never came and the page was blank (operator,
  // 2026-09-14, "/sidekick/dina/new" under the Home project). The panel moves
  // to the scope's first agent instead, as `/sidekick` does; an open chat is
  // left alone, since it is a real chat whatever the scope says.
  useEffect(() => {
    if (!agentsReady || !routeAgentId || route.kind === "session") return;
    if (agents.some((agent) => agent.id === routeAgentId)) return;
    const fallback = sidekickAgentChips(agents, usage, null, 1)[0]?.id;
    if (fallback) go(sidekickAgentPath(fallback), true);
  }, [agentsReady, agents, routeAgentId, route.kind, usage, go]);

  // Remember what is open so the next opening lands back on it.
  useEffect(() => {
    if (route.kind === "root") return;
    writeSidekickPanelState(surfaceKey, {
      agentId: routeAgentId,
      sessionKey: openSessionKey,
    });
  }, [route.kind, routeAgentId, openSessionKey, surfaceKey]);

  const openInBrowser = useCallback(() => {
    window.open(browserUrlForSidekickRoute(window.location.origin, route), "_blank");
  }, [route]);

  const openChat = useCallback(
    (sessionKey: string) => {
      const path = sidekickPathForSessionKey(sessionKey);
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

  // The same rule <Layout> applies on its routes: a chat opened from the
  // strip or the helpers map hides the transcript until the navigation
  // commits, and the panel is outside <Layout>, so nothing cleared the flag
  // here and the panel stayed blank until a reload (operator, 2026-09-16).
  useLayoutEffect(() => {
    finishSidebarNavigation();
  }, [location.key]);

  const openTitle = openRow ? displayTitle(chatTitleOrDefault(openRow.title, openRow.pinLabel)) : "New chat";

  // `root` shows the list too, empty, for the one render before the redirect.
  const showChat = route.kind === "session" || route.kind === "newChat";

  return (
    <ChatOpenerContext.Provider value={openChat}>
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
        <SidekickHeader
          agents={agents}
          usage={usage}
          currentAgentId={routeAgentId}
          onSelectAgent={(agentId) => go(sidekickAgentPath(agentId))}
          onNewChat={() => go(sidekickNewChatPath(routeAgentId))}
          newChatBlocked={allProjects ? NEW_CHAT_NEEDS_PROJECT : undefined}
          onOpenInBrowser={openInBrowser}
          font={font}
          onToggleFont={toggleFont}
          pinned={presentation.sidebar && !framedByExtension ? panelPinned : undefined}
          onTogglePin={presentation.sidebar && !framedByExtension ? togglePanelPin : undefined}
          onClose={presentation.sidebar ? (framedByExtension ? () => sidekickRequestFrameClose(window, legacyHost) : sidekickRequestPanelClose) : undefined}
        />
        {!showChat ? (
          <SidekickAgentBar
            agent={currentAgent}
            agents={agents}
            onSelectAgent={(agentId) => go(sidekickAgentPath(agentId))}
          />
        ) : (
          <SidekickChatBar
            title={openTitle}
            onBack={() => go(sidekickAgentPath(routeAgentId ?? "main"))}
            controls={openSessionKey ? <ChatHeaderControls sessionKey={openSessionKey} flat /> : undefined}
          />
        )}
        <main
          data-sidebar-page-surface
          data-assist-surface="Chat"
          // The panel's type scale is scoped to the conversation and nothing
          // else (index.css, "The Sidekick side panel's type scale"): the
          // header, the chat list and the footer are already at the desktop's
          // own size, and only the chat below came in at the web app's 16 px.
          // Marked here rather than on a wrapper of its own so the chat's
          // layout is untouched -- the list and the chat never show together.
          data-sidekick-chat={showChat ? "" : undefined}
          className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {!showChat ? (
            // The sidebar's own list, scoped to the header's agent across
            // every project, opening chats on the panel's route. The site's
            // pins, folders, day groups, unread filter and "Mark all read"
            // come with it (SidebarRecentChatsSidekickScope).
            <div data-testid="sidekick-chat-list" className="flex h-full min-h-0 flex-col">
              <SidebarRecentChats
                agents={agents}
                agentsReady={agentsReady}
                sidekick={{ agentId: routeAgentId, activeKey: openSessionKey, onOpen: openChat }}
              />
            </div>
          ) : (
            <Chat />
          )}
        </main>
        {!showChat ? (
          <SidekickFooter onNewChat={() => go(sidekickNewChatPath(routeAgentId))} />
        ) : null}
      </div>
    </SidebarCollapseProvider>
    </ChatOpenerContext.Provider>
  );
}
