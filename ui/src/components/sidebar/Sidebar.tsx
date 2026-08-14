import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { ChevronDown, ChevronLeft, ChevronRight, Loader2, MessageSquare, Settings, Trash2 } from "lucide-react";
import NavMenu from "@/components/nav/NavMenu";
import { filterNavTree, type NavNode } from "@/components/nav/nav-tree";
import { useActiveFlowRunCount } from "@/hooks/useFlowRuns";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { SIDEBAR_RAIL_WIDTH, SIDEBAR_TAB_CLASSES } from "@/components/nav/sidebar-tab";
import { useSidebarResize } from "@/hooks/useSidebarResize";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { useSidebarRailState } from "@/hooks/useSidebarRailState";
import { useChatTrashCount } from "@/hooks/useChatTrashCount";
import { resolveSidebarAgentScope, sidebarAgentIdForPath } from "@/lib/sidebar-agent-scope";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import { GatewayContext } from "@/gateway/store";
import { saveConfig, defaultConfig, loadConfig, getEasyAuthUrl, isDirectMode } from "@/gateway/settings";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import { useProject } from "@/contexts/ProjectContext";
import { listAllTrashedChats, permanentlyDeleteChat, trashSubtreeRoots } from "@/lib/chat-trash";
import { describeTrashFailures, errorMessage, showPersistentTrashError, type TrashOperationFailure } from "@/lib/trash-notifications";
import { afterNextPaint, beginSidebarChatNavigation, beginSidebarPageNavigation, finishSidebarNavigation } from "@/lib/sidebar-navigation";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { AccountMenuContent } from "./AccountMenuContent";
import { OPEN_MENU_KEY, isNewChatPath, sidebarMenuStateForPath, sidebarNavItemsForPresentation } from "./nav-items";
import { SidebarRecentChats } from "./recent-chats/SidebarRecentChats";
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
  const cancelScheduledNavigationRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelScheduledNavigationRef.current?.();
    cancelScheduledNavigationRef.current = null;
    finishSidebarNavigation();
  }, []);

  const onDragStart = useSidebarResize({
    width: sidebarWidth,
    setWidth: setSidebarWidth,
    storageKey: SIDEBAR_WIDTH_STORAGE_KEY,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
  });

  const gateway = useContext(GatewayContext);
  const trashCount = useChatTrashCount();
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const showDevelopmentMenu = DEVELOPMENT_ENABLED && developmentMode;
  const routeOpenMenu = sidebarMenuStateForPath(location.pathname).openMenu;
  // Accordion: only one top-level section is open at a time. The mobile
  // drawer ignores desktop persistence and starts from the active route.
  const [openMenu, setOpenMenu] = useState<string | null>(() => (
    drawer ? routeOpenMenu : localStorage.getItem(OPEN_MENU_KEY) || null
  ));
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

  // In the collapsed rail a group row has nowhere to expand into, so it opens
  // the sidebar and lands on that section instead of toggling in place.
  const handleCollapsedGroupClick = useCallback((key: string) => {
    setMenuPulse((p) => p + 1);
    setCollapsed(false);
    setOpenMenu(key);
    if (!drawer) localStorage.setItem(OPEN_MENU_KEY, key);
  }, [drawer, setCollapsed]);

  // The route's parent menu section follows navigation: landing anywhere
  // inside a section — from its own child rows, an in-page link, or a deep
  // link — opens that section so the sidebar always shows where you are. Only
  // navigation re-runs this, so manually closing a section while sitting on one
  // of its pages sticks until the next route change.
  useEffect(() => {
    if (drawer) {
      setOpenMenu(routeOpenMenu);
      return;
    }
    if (!routeOpenMenu) return;
    setOpenMenu(routeOpenMenu);
    localStorage.setItem(OPEN_MENU_KEY, routeOpenMenu);
    // location.pathname is a dep in its own right so moving BETWEEN two
    // children of the same section still re-asserts that section open.
  }, [drawer, location.pathname, routeOpenMenu]);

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

  // Expanded, "New chat" renders as the pinned row above the scroller instead
  // of inside the nav, so it is dropped from the tree there.
  const navTree = useMemo(
    () => filterNavTree(visibleNavItems, {
      projects: projectsEnabled,
      advanced: devMode,
      development: showDevelopmentMenu,
    }).filter((node) => collapsed || node.to !== "/"),
    [collapsed, devMode, projectsEnabled, showDevelopmentMenu, visibleNavItems],
  );

  const navBadgeCounts = useMemo(
    () => ({ activeFlowRuns: activeFlowRunCount }),
    [activeFlowRunCount],
  );

  const navLeafActive = useCallback(
    (node: NavNode) => (node.to === "/" ? isNewChatActive : undefined),
    [isNewChatActive],
  );

  const navDestination = useCallback(
    (node: NavNode) => (node.to === "/" && scopedAgentId ? `/chat/${scopedAgentId}` : node.to),
    [scopedAgentId],
  );

  const navLabelSuffix = useCallback(
    (node: NavNode, active: boolean) => (node.to === "/" && scopedAgentName ? (
      <span className={active ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}> – {scopedAgentName}</span>
    ) : null),
    [scopedAgentName],
  );

  const handleNavMenuClick = useCallback((
    event: React.MouseEvent<HTMLAnchorElement>,
    node: NavNode,
    destination: string,
  ) => {
    handleSidebarRouteClick(event, destination, node.to === "/" ? "chat" : "page", () => {
      if (node.to === "/") resetChat(scopedAgentId ?? undefined);
      // Collapse only for a STANDALONE TOP-LEVEL item, so an open section does
      // not linger after you navigate away from it. A row inside a section must
      // not collapse it: the route effect immediately reopens the section it
      // just closed, which reads as the row flickering shut and back open.
      const topLevel = navTree.some((candidate) => candidate.key === node.key);
      if (topLevel && !node.children) collapseMenus();
    });
  }, [collapseMenus, handleSidebarRouteClick, navTree, resetChat, scopedAgentId]);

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
        <NavMenu
          tree={navTree}
          pathname={location.pathname}
          openKey={openMenu}
          onToggle={toggleMenu}
          collapsed={collapsed}
          onCollapsedGroupClick={handleCollapsedGroupClick}
          onNavigate={handleNavMenuClick}
          isLeafActive={navLeafActive}
          destinationFor={navDestination}
          renderLabelSuffix={navLabelSuffix}
          badgeCounts={navBadgeCounts}
        />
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
                    if (drawer) navigateAfterSidebarReveal("/admin");
                    else navigate("/admin");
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
                onClick={() => navigateAfterSidebarReveal("/admin")}
                className={`shrink-0 rounded-lg items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors ${drawer ? "flex h-11 w-11" : "hidden h-8 w-8 md:flex"}`}
                title="Admin"
                aria-label="Admin"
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
              onClick={() => navigateAfterSidebarReveal("/admin")}
              className="shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
              title="Admin"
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
                onSettings={() => navigate("/admin")}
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
          style={{ left: collapsed ? SIDEBAR_RAIL_WIDTH : sidebarWidth }}
          // The `left` x is the sidebar's right edge (the seam). Expanded: centre
          // the tab on it (-translate-x-1/2). Collapsed: nudge it right so ~3/4
          // sits past the seam (-translate-x-1/4).
          className={`${SIDEBAR_TAB_CLASSES} bottom-20 ${collapsed ? "-translate-x-1/4" : "-translate-x-1/2"}`}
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
