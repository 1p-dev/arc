import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { useInboxRowToList } from "@/components/inbox-unified/inbox-back";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Loader2, Plus, Search } from "lucide-react";
import NavMenu, { COLUMN_ICON, COLUMN_ICON_STROKE, COLUMN_INACTIVE, COLUMN_LEAF_ACTIVE, COLUMN_ROW } from "@/components/nav/NavMenu";
import { filterNavTree, type NavNode } from "@/components/nav/nav-tree";
import { useActiveFlowRunCount } from "@/hooks/useFlowRuns";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSession } from "@/contexts/SessionContext";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { searchLauncherTarget, shellSearchShortcutLabel } from "@/components/shell/useShellSearch";
import { useSidebarPeek, type SidebarPeekOptions } from "@/hooks/useSidebarPeek";
import { cn } from "@/lib/utils";
import { SidebarResizeSeam } from "./SidebarResizeSeam";
import { SidebarToggle } from "./SidebarToggle";
import { SidebarUserCard } from "./SidebarUserCard";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { useSidebarRailState } from "@/hooks/useSidebarRailState";
import { useChatTrashCount } from "@/hooks/useChatTrashCount";
import { resolveSidebarAgentRoster, resolveSidebarAgentScope, sidebarAgentIdForPath } from "@/lib/sidebar-agent-scope";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { filterChatCapableAgents } from "@/lib/agent-detail-policy";
import { GatewayContext } from "@/gateway/store";

import { chatTitleOrDefault } from "@/components/session-helpers";

import { useProject } from "@/contexts/ProjectContext";
import { ProjectSelector } from "@/components/ProjectSelector";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import { listAllTrashedChats, permanentlyDeleteChat, trashSubtreeRoots } from "@/lib/chat-trash";
import { describeTrashFailures, errorMessage, showPersistentTrashError, type TrashOperationFailure } from "@/lib/trash-notifications";
import { afterNextPaint, beginSidebarChatNavigation, beginSidebarPageNavigation, clearSidebarChatContextHandoff, finishSidebarNavigation } from "@/lib/sidebar-navigation";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

import { OPEN_MENU_KEY, isNewChatPath, sidebarMenuStateForPath, sidebarNavItemsForPresentation } from "./nav-items";
import { pageHref, type AppPage } from "@/components/pages/page-types";
import { DeletePageAlertDialog } from "@/components/pages/PageConfirmDialogs";
import { SidebarPageEditor } from "@/components/pages/SidebarPageEditor";
import { SidebarPageRowMenu } from "@/components/pages/SidebarPageRowMenu";
import { pageIdFromSidebarNavKey, useSidebarPages } from "@/components/pages/useSidebarPages";
import { SidebarRecentChats } from "./recent-chats/SidebarRecentChats";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { DEFAULT_SITE_NAME } from "@/lib/default-site-name";

/** The one icon's holder: 10px down, in the chat's 52px lane and over the title row. */
const TOGGLE_HOLDER_CLASS =
  "absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none";
/** While tabs hold the sidebar's room the chat has the pages' 43px header band, so the icon centres on it as the
 *  corner does (--shell-bell-top), sliding there by transform (private-repo/1p/plans/panels/ B7). */
const TOGGLE_HOLDER_BAND_CLASS = `${TOGGLE_HOLDER_CLASS} md:translate-y-[var(--shell-bell-top)]`;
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
    peeking,
    sidebarWidth,
    setSidebarWidth,
  } = useSidebarCollapse();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    collapsed: desktopHidden,
    revealOnSidebarInteraction,
    shouldDeferNavigation,
    runAfterSidebarReveal,
    finishSidebarReveal,
  } = useSidebarRailState(location.pathname);
  // The phone drawer is the pinned desktop column: the sheet is open or
  // closed instead, so it never reads the hidden state and never writes it.
  // While tabs (a wide preview) hold the sidebar's room it is hidden whatever the operator chose, and only ever
  // floats over the page on a peek (private-repo/1p/plans/panels/, operator 2026-10-13).
  const hidden = drawer ? false : desktopHidden || overrideHidden;
  const panelsOpen = usePanelsOpen();
  // The one icon and the aside, for the peek controller (rulings 15 to 17).
  const iconRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  // The wordmark is the tenant's site name, the one the tab title shows
  // (ruling 20: text only, no mark).
  const { settings: siteSettings } = useSiteSettings();
  const siteName = siteSettings.siteName.trim() || DEFAULT_SITE_NAME;
  const activeFlowRunCount = useActiveFlowRunCount();
  const cancelScheduledNavigationRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancelScheduledNavigationRef.current?.();
    cancelScheduledNavigationRef.current = null;
    finishSidebarNavigation();
  }, []);

  const gateway = useContext(GatewayContext);
  const trashCount = useChatTrashCount();
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  // The desktop column's project picker, open in place, fills the column.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  // The chat search under the agent row holds text: its results run to the foot of the column, so the person's
  // card steps aside too (Frank, 2026-11-15), set in the same event as the list's swap.
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const showDevelopmentMenu = DEVELOPMENT_ENABLED && developmentMode;
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();
  const routeOpenMenu = sidebarMenuStateForPath(location.pathname).openMenu;
  // Accordion: only one top-level section is open at a time. The mobile
  // drawer ignores desktop persistence and starts from the active route.
  const [openMenu, setOpenMenu] = useState<string | null>(() => (
    drawer ? routeOpenMenu : localStorage.getItem(OPEN_MENU_KEY) || null
  ));
  const { resetChat, selectedAgentId } = useSession();
  const {
    enabled: projectsEnabled,
    allProjects,
    ready: projectScopeReady,
    scopeProjectId,
  } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  // "New chat" composes for the scoped agent (set via the agent picker in the
  // chat list below); main is the default and stays undecorated. The name is
  // shown as a truncated suffix on the nav label.
  const { data: navAgentsData, loading: navAgentsLoading } = useAgentsMonitor();
  const allNavAgents = useMemo(() => navAgentsData?.agents ?? [], [navAgentsData?.agents]);
  const { agents: projectNavAgents, ready: projectNavAgentsReady } = useProjectScopedAgentsState(allNavAgents);
  const { agents: navAgents, ready: navAgentsReady } = resolveSidebarAgentRoster(
    allNavAgents,
    projectNavAgents,
    {
      projectsEnabled,
      allProjects: sidebarAllProjects,
      projectScopeReady,
      agentsLoading: navAgentsLoading,
      projectAgentsReady: projectNavAgentsReady,
    },
  );
  const chatNavAgents = useMemo(
    () => filterChatCapableAgents(navAgents),
    [navAgents],
  );
  const requestedAgentId = sidebarAgentIdForPath(location.pathname, selectedAgentId);
  const projectSelectedAgentId = resolveSidebarAgentScope(chatNavAgents, requestedAgentId, navAgentsReady).agentId;
  const scopedAgentId = projectSelectedAgentId && projectSelectedAgentId !== "main" ? projectSelectedAgentId : null;
  const scopedAgent = scopedAgentId ? chatNavAgents.find((a) => a.id === scopedAgentId) : undefined;
  const scopedAgentName = scopedAgentId ? (scopedAgent?.name || scopedAgentId) : null;
  // Who the operator is: their contact card, never Branding. Two component-local
  // failure flags drive the fallback chain (the card's picture -> Gravatar ->
  // initials) so a picture that will not load or a Gravatar miss falls through
  // cleanly instead of rendering a broken <img>. Reset whenever a source
  // changes so a new picture or a renamed operator gets another chance to load.
  const operator = useOperatorIdentity();
  const uploadedAvatarSrc = operator.avatarUrl;
  const derivedAvatarUrl = operator.gravatarUrl;
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [gravatarFailed, setGravatarFailed] = useState(false);
  useEffect(() => {
    setAvatarFailed(false);
    setGravatarFailed(false);
  }, [uploadedAvatarSrc, derivedAvatarUrl]);

  const resolvedAvatarSrc =
    (!avatarFailed ? uploadedAvatarSrc : undefined)
    ?? (!gravatarFailed ? derivedAvatarUrl : undefined)
    ?? null;
  const visibleNavItems = sidebarNavItemsForPresentation(presentation);
  const concreteProjectAvailable = !projectsEnabled || !allProjects;
  // New chat stays under All projects too, where a chat still needs a project:
  // there it opens the page that asks which (Frank, 2026-11-16).
  const showPinnedNewChat = visibleNavItems.some((item) => item.to === "/");
  const newChatNeedsProject = !concreteProjectAvailable;

  // Empties what the badge counts: the scoped project's Trash, or every
  // project's under All projects. The dialog quotes that same count.
  const emptyTrash = useCallback(async () => {
    setEmptyingTrash(true);
    let removed = 0;
    const failed = new Map<string, TrashOperationFailure>();
    try {
      const snapshot = await listAllTrashedChats(
        gateway,
        scopeProjectId ? { projectId: scopeProjectId } : {},
      );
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
  }, [gateway, scopeProjectId]);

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
    } else if (href === NEW_CHAT_PROJECT_ROUTE) {
      beforeNavigation = collapseMenus;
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

  // A click inside a peeking sidebar pins it first (runAfterSidebarReveal)
  // and its navigation waits for the reveal to land. Pinning moves the aside
  // from its peek into the flow with no transition to wait for, so the commit
  // that pins is the reveal: what was waiting runs once it has painted.
  useEffect(() => {
    if (!hidden) finishSidebarReveal();
  }, [hidden, finishSidebarReveal]);

  // "New chat" renders as the pinned row above the scroller instead of inside
  // the nav, so it is dropped from the tree. Own configurable pages (`onMenu: true`)
  // follow the tree's own rows, one row each, opening `/pages/<pageId>`.
  const sidebarPages = useSidebarPages();
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const editingPage = editingPageId ? sidebarPages.pagesById.get(editingPageId) ?? null : null;
  const [deletingSidebarPage, setDeletingSidebarPage] = useState<AppPage | null>(null);
  const deleteSidebarRowRef = useRef<HTMLElement | null>(null);

  const navTree = useMemo(
    () => filterNavTree(visibleNavItems, {
      projects: projectsEnabled,
      concreteProject: concreteProjectAvailable,
      advanced: devMode,
      development: showDevelopmentMenu,
      promptCapture: promptCaptureEnabled,
    }).filter((node) => node.to !== "/").concat(sidebarPages.nodes),
    [concreteProjectAvailable, devMode, projectsEnabled, promptCaptureEnabled, showDevelopmentMenu, sidebarPages.nodes, visibleNavItems],
  );

  const handleDeleteSidebarPage = useCallback(
    async (pageId: string) => {
      const deleted = await sidebarPages.deletePage(pageId);
      if (!deleted) return;
      const targetPath = pageHref(pageId);
      if (location.pathname === targetPath || location.pathname.startsWith(`${targetPath}/`)) {
        navigate("/dashboard", { replace: true });
      }
    },
    [location.pathname, navigate, sidebarPages],
  );

  const renderPageRowWrapper = useCallback(
    (node: NavNode, row: ReactNode) => {
      const pageId = pageIdFromSidebarNavKey(node.key);
      if (!pageId) return row;
      const page = sidebarPages.pagesById.get(pageId);
      if (!page) return row;
      return (
        <SidebarPageRowMenu
          page={page}
          onEdit={(target) => setEditingPageId(target.id)}
          onHide={(target) => void sidebarPages.updatePage({ id: target.id, onMenu: false })}
          onRequestDelete={(target, rowEl) => {
            deleteSidebarRowRef.current = rowEl;
            setDeletingSidebarPage(target);
          }}
        >
          {row as ReactElement}
        </SidebarPageRowMenu>
      );
    },
    [sidebarPages],
  );

  // The Inbox row's count is the corner's tray icon's: what needs the operator, from the one Inbox provider.
  const inboxNeedsYou = useInboxSourcesOptional()?.needsYouCount ?? 0;
  const navBadgeCounts = useMemo(
    () => ({ activeFlowRuns: activeFlowRunCount, inboxNeedsYou }),
    [activeFlowRunCount, inboxNeedsYou],
  );

  const navLeafActive = useCallback(
    (node: NavNode) => (node.to === "/" ? isNewChatActive : undefined),
    [isNewChatActive],
  );

  const navDestination = useCallback(
    (node: NavNode) => (node.to === "/" && scopedAgentId ? `/chat/${scopedAgentId}` : node.to),
    [scopedAgentId],
  );

  // The scoped agent's name dims through the opaque muted tone on every row
  // state (ruling 4: no alpha on text); it holds its contrast on the active tone.
  const navLabelSuffix = useCallback(
    (node: NavNode) => (node.to === "/" && scopedAgentName ? (
      <span className="text-muted-foreground"> – {scopedAgentName}</span>
    ) : null),
    [scopedAgentName],
  );

  // The Inbox row with an entry open goes back to its list, as Back does (inbox-back.ts).
  const inboxEntryToList = useInboxRowToList();
  const inboxEntryToListRef = useRef(inboxEntryToList);
  inboxEntryToListRef.current = inboxEntryToList;

  const handleNavMenuClick = useCallback((
    event: React.MouseEvent<HTMLAnchorElement>,
    node: NavNode,
    destination: string,
  ) => {
    if (node.key === "inbox" && inboxEntryToListRef.current(event)) {
      event.preventDefault();
      return;
    }
    // A section that is also a page (Dashboard) is one press (operator,
    // 2026-10-13: "when clicking on dashboard anywhere, it should always go to
    // the dashboard page", and "if clicked again while on the page it should
    // contract the menu"). Away from its page the press goes there and opens
    // the section; on its page, where the route does not change, it opens or
    // closes the section.
    if (node.children?.length) {
      if (node.to !== undefined && location.pathname === node.to) {
        toggleMenu(node.key);
      } else {
        setMenuPulse((p) => p + 1);
        setOpenMenu(node.key);
        if (!drawer) localStorage.setItem(OPEN_MENU_KEY, node.key);
      }
    }
    handleSidebarRouteClick(event, destination, node.to === "/" ? "chat" : "page", () => {
      if (node.to === "/") resetChat(scopedAgentId ?? undefined);
      // Collapse only for a STANDALONE TOP-LEVEL item, so an open section does
      // not linger after you navigate away from it. A row inside a section must
      // not collapse it: the route effect immediately reopens the section it
      // just closed, which reads as the row flickering shut and back open.
      const topLevel = navTree.some((candidate) => candidate.key === node.key);
      if (topLevel && !node.children) collapseMenus();
    });
  }, [collapseMenus, drawer, handleSidebarRouteClick, location.pathname, navTree, resetChat, scopedAgentId, toggleMenu]);

  // The nav block, passed into SidebarRecentChats as topContent so the whole
  // sidebar body (nav + agent scope + chats) shares one scroller. The mock's
  // single column (.nav): rows 1px apart inside an 8px gutter.
  const navSection = (
      <nav data-sidebar-nav className="shrink-0 space-y-px px-2 pt-px">
        {/* "New chat" is NOT in this (scrolling) list -- it renders as the
            pinned newChatRow above the scroller so it stays at the top however
            deep the chat list is scrolled. (CSS sticky can't do this: a sticky
            row can never escape its parent nav's box, which scrolls away
            entirely.) */}
        <NavMenu
          tree={navTree}
          pathname={location.pathname}
          openKey={openMenu}
          onToggle={toggleMenu}
          onNavigate={handleNavMenuClick}
          isLeafActive={navLeafActive}
          destinationFor={navDestination}
          renderLabelSuffix={navLabelSuffix}
          renderRowWrapper={renderPageRowWrapper}
          badgeCounts={navBadgeCounts}
          shape="row"
        />
      </nav>
  );
  // Pinned "New chat" row: sits ABOVE the scroller so it stays at the top of
  // the sidebar no matter how far the list below is scrolled, and is the same
  // row as the nav's (COLUMN_ROW). Fresh chat for the scoped agent, bare "/"
  // for main. Under All projects it opens the project chooser in the page
  // instead, with no agent named: the chat takes the chosen project's.
  // 8px under the title row, so New chat does not sit tight against the project selector (operator, 2026-10-27).
  const newChatAgentName = newChatNeedsProject ? null : scopedAgentName;
  const newChatCurrent = newChatNeedsProject ? location.pathname === NEW_CHAT_PROJECT_ROUTE : isNewChatActive;
  const newChatRow = (
    <div data-sidebar-new-chat-row className="shrink-0 px-2 pt-2">
      <NavLink
        to={newChatNeedsProject ? NEW_CHAT_PROJECT_ROUTE : "/"}
        data-sidebar-navigation-row
        data-sidebar-navigation-current={newChatCurrent ? "true" : undefined}
        onClick={(event) => newChatNeedsProject
          ? handleSidebarRouteClick(event, NEW_CHAT_PROJECT_ROUTE, "page", collapseMenus)
          : handleSidebarRouteClick(
            event,
            scopedAgentId ? `/chat/${scopedAgentId}` : "/",
            "chat",
            () => {
              // A new chat has no usage coming, so the gauge the navigation just
              // carried over would never be replaced -- it would sit there showing
              // the previous conversation's percentage.
              clearSidebarChatContextHandoff();
              resetChat(scopedAgentId ?? undefined);
              collapseMenus();
            },
          )}
        className={`${COLUMN_ROW} ${newChatCurrent ? COLUMN_LEAF_ACTIVE : COLUMN_INACTIVE}`}
        title={newChatAgentName ? `New chat – ${newChatAgentName}` : undefined}
      >
        {/* The demo's `+` (shell-mock.html, the single column's New chat). */}
        <Plus className={COLUMN_ICON} strokeWidth={COLUMN_ICON_STROKE} aria-hidden="true" />
        <span className="flex-1 min-w-0 truncate">
          New chat
          {/* Dimmed through the opaque muted tone, active or not (ruling 4). */}
          {newChatAgentName && (
            <span className="text-muted-foreground"> – {newChatAgentName}</span>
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
    // The mock's 26px avatar: 11px semibold initials.
    <span className="text-[11px] font-semibold leading-none">{operator.initials}</span>
  );

  // The title row (B75, operator 2026-10-27): the project selector, right of
  // the sidebar icon, where the wordmark was; the wordmark stays only where
  // Projects is off (ruling 20: text, no mark). On the desktop the row starts
  // 46px in, after the floating icon (12px in, 32px wide), and search is in
  // the status corner. The drawer has no icon over it and no corner search,
  // so it keeps the search icon, clear of the close button at its right.
  const drawerSearch = drawer ? (
    <button
      type="button"
      data-sidebar-touch-target
      onClick={() => navigateAfterSidebarReveal(searchLauncherTarget(location.pathname))}
      aria-label="Search"
      title={`Search (${shellSearchShortcutLabel()})`}
      className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
    >
      <Search className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
    </button>
  ) : null;
  const titleRowFrame = (content: ReactNode) => (
    <div
      data-sidebar-title-row
      className={cn(
        "flex h-12 shrink-0 items-center gap-0.5",
        drawer ? "pl-3.5 pr-14" : "pl-[46px] pr-2",
      )}
    >
      {content}
      {drawerSearch}
    </div>
  );
  // The project row's avatar opens the Dashboard and its name opens the
  // picker, which opens below the title row (B13, B75).
  const titleRow = projectsEnabled ? (
    <ProjectSelector onInlineOpenChange={setProjectPickerOpen} wrapRow={titleRowFrame} />
  ) : (
    titleRowFrame(
      <span className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground">
        {siteName}
      </span>,
    )
  );

  const sidebarContent = (
    <>
      {titleRow}
      {/* While the desktop column's project picker is open it fills the
          column, so New chat, the scroller and the person's card step aside
          (operator, 2026-11-15: the card goes too): hidden, not unmounted, so
          the chat list keeps its place (B29). `contents` leaves them the
          column's own children the rest of the time. */}
      <div data-sidebar-below-project className={projectPickerOpen ? "hidden" : "contents"}>
        {/* New chat pins above the scroller; the rest of the nav rides inside
            SidebarRecentChats' scroller as topContent, so exactly one copy of
            each exists. The drawer has no New chat row (the bottom bar has it). */}
        {showPinnedNewChat ? newChatRow : null}

        {/* Recent chats -- fills the remaining space. Mounted once, in every
            state (B29): hiding, peeking and pinning never remount it, so the
            list never refetches and never jerks. */}
        <SidebarRecentChats agents={navAgents} agentsReady={navAgentsReady} onNavigate={handleSidebarNavigate} menuPulse={menuPulse} onPickerActivity={collapseNavSections} topContent={navSection} onSearchOpenChange={setChatSearchOpen} />

        {/* The person's card and Trash (rulings 12 and 13): `mt-auto` pins the
            row to the bottom of the column when the chat list above is short.
            Hidden, not unmounted, while the chat search shows its results. */}
        <div data-sidebar-user-card-slot className={chatSearchOpen ? "hidden" : "contents"}>
        <SidebarUserCard
          drawer={drawer}
          userAvatar={userAvatar}
          operatorName={operator.displayName}
          {...(operator.description ? { operatorDescription: operator.description } : {})}
          operatorCardPath={operator.cardPath}
          trashCount={trashCount}
          gateway={gateway}
          setEmptyTrashOpen={setEmptyTrashOpen}
          navigateAfterSidebarReveal={navigateAfterSidebarReveal}
          onNavigate={onNavigate}
        />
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
      ) : (
        <>
          {/* The one icon (ruling 19): over the title row's left end while the
              sidebar is pinned, at the page's top left while it is hidden, the
              same spot in both, above the aside so a peek slides in under it.
              The peek controller watches it (rulings 15 to 17). The holder
              carries the position: the toggle's own `shell-backed` rule
              (index.css, after the utilities) makes the button
              `position: relative`, which beats `absolute` on the button and
              would put it in the row's flow, 32px in front of the aside. */}
          <div
            data-sidebar-toggle-holder
            className={overrideHidden && panelsOpen ? TOGGLE_HOLDER_BAND_CLASS : TOGGLE_HOLDER_CLASS}
          >
            <SidebarToggle ref={iconRef} />
          </div>
          <SidebarPeekController iconRef={iconRef} asideRef={asideRef} />
          {/* The aside stays mounted in every state: pinned it is in the flow
              with its drag seam; hidden it is off the left edge of the shell
              row, out of the tab order; peeking it slides over the page on the
              floating tier (rulings 14 to 17, the mock's .hidden-side). While
              tabs hold its room (B10) it is hidden and only floats. */}
          {(
            <aside
              ref={asideRef}
              data-sidebar-navigation-scope
              data-sidebar-state={hidden ? (peeking ? "peek" : "hidden") : "pinned"}
              aria-hidden={hidden && !peeking ? true : undefined}
              {...({ inert: hidden && !peeking ? "" : undefined } as Record<string, unknown>)}
              className={cn(
                "hidden h-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground md:flex",
                hidden
                  ? "absolute bottom-0 left-0 top-0 z-40 transition-transform [transition-duration:160ms] ease-out motion-reduce:transition-none"
                  : "relative z-20",
                hidden && !peeking && "-translate-x-full",
                hidden && peeking && "translate-x-0 shadow-floating",
              )}
              style={{ width: sidebarWidth }}
              onClickCapture={handleDesktopSidebarClickCapture}
            >
              {sidebarContent}
              {/* The floating scrollbar uses z-30. Keep the outer 4px seam above
                  it so resizing remains available while leaving the inner track
                  draggable. A keyboard reaches it too: the last stop in the
                  sidebar, a separator the arrow keys move. */}
              {!hidden && (
                <SidebarResizeSeam
                  label="Resize the sidebar"
                  width={sidebarWidth}
                  setWidth={setSidebarWidth}
                  storageKey={SIDEBAR_WIDTH_STORAGE_KEY}
                  min={SIDEBAR_MIN_WIDTH}
                  max={SIDEBAR_MAX_WIDTH}
                />
              )}
            </aside>
          )}
        </>
      )}

      {editingPage ? (
        <SidebarPageEditor
          page={editingPage}
          onClose={() => setEditingPageId(null)}
          onUpdate={sidebarPages.updatePage}
          onDelete={() => handleDeleteSidebarPage(editingPage.id)}
        />
      ) : null}

      <DeletePageAlertDialog
        open={Boolean(deletingSidebarPage)}
        pageTitle={deletingSidebarPage?.title ?? ""}
        returnFocusTo={deleteSidebarRowRef}
        onOpenChange={(open) => {
          if (!open) setDeletingSidebarPage(null);
        }}
        onConfirm={() => {
          if (!deletingSidebarPage) return;
          const id = deletingSidebarPage.id;
          setDeletingSidebarPage(null);
          return handleDeleteSidebarPage(id);
        }}
      />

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

/**
 * Runs the peek controller (useSidebarPeek) for the desktop presentation only:
 * the drawer has no icon to rest on and no hidden state to peek from.
 */
function SidebarPeekController({ iconRef, asideRef }: SidebarPeekOptions) {
  useSidebarPeek({ iconRef, asideRef });
  return null;
}
