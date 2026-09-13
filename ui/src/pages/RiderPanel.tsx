import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import Chat from "@/pages/Index";
import { RiderHeader } from "@/components/rider/RiderHeader";
import { RiderAgentBar, RiderChatBar } from "@/components/rider/RiderSubBars";
import { RiderFooter } from "@/components/rider/RiderFooter";
import { sessionTitle } from "@/components/session-helpers";
import { displayTitle } from "@/components/sidebar/recent-chats/session-rows";
import { SidebarRecentChats } from "@/components/sidebar/recent-chats/SidebarRecentChats";
import { GatewayContext } from "@/gateway/store";
import { patchCachedSessionIndexEntry, useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { errorMessage } from "@/lib/trash-notifications";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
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
  writeRiderPanelState,
  type RiderFont,
} from "@/lib/rider-panel";
import { useAgentsMonitor } from "@/monitors/hooks";
import { toast } from "sonner";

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
  // The open chat's row: its title for the bar, and its pin
  // ---------------------------------------------------------------------
  // The list below is the sidebar's own (SidebarRecentChats), so the panel
  // holds no rows of its own any more; the one row it still needs is the open
  // chat's, for the bar above it, and that comes from the session index cache
  // the chat header reads too (ChatHeaderControls).
  const gw = useContext(GatewayContext);
  const openRow = useSessionIndexEntry(openSessionKey);
  const openPinned = openRow?.isPinned === true;
  const [pinBusy, setPinBusy] = useState(false);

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

  const openTitle = openRow ? displayTitle(sessionTitle(openRow)) : "New chat";
  const toggleOpenPin = useCallback(async () => {
    if (!openSessionKey || pinBusy) return;
    setPinBusy(true);
    try {
      const response = await gw.request(
        openPinned ? "session_index.unpin" : "session_index.pin",
        openPinned ? { sessionKey: openSessionKey } : { sessionKey: openSessionKey, label: openTitle },
      );
      if (!response.ok) {
        throw new Error(response.error?.message || `Could not ${openPinned ? "unpin" : "pin"} chat`);
      }
      patchCachedSessionIndexEntry(gw, openSessionKey, { isPinned: !openPinned });
    } catch (error) {
      toast.error(errorMessage(error, openPinned ? "The chat could not be unpinned." : "The chat could not be pinned."));
    } finally {
      setPinBusy(false);
    }
  }, [gw, openPinned, openSessionKey, openTitle, pinBusy]);

  // `root` shows the list too, empty, for the one render before the redirect.
  const showChat = route.kind === "session" || route.kind === "newChat";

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
            pinned={openPinned}
            pinBusy={!openSessionKey || pinBusy}
            onBack={() => go(riderAgentPath(routeAgentId ?? "main"))}
            onTogglePin={() => { void toggleOpenPin(); }}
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
            // The sidebar's own list, scoped to the header's agent across
            // every project, opening chats on the panel's route. The site's
            // pins, folders, day groups, unread filter and "Mark all read"
            // come with it (SidebarRecentChatsRiderScope).
            <div data-testid="rider-chat-list" className="flex h-full min-h-0 flex-col">
              <SidebarRecentChats
                agents={agents}
                agentsReady={agentsReady}
                rider={{ agentId: routeAgentId, activeKey: openSessionKey, onOpen: openChat }}
              />
            </div>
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
