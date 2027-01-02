import { useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ConnectedAppRail } from "@/components/app-rail/ConnectedAppRail";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { useRailProjectSwitch } from "@/components/app-rail/useRailPress";
import { OperatorAvatarFace } from "@/components/OperatorAvatar";
import { ProjectList, focusNewChatComposer } from "@/components/ProjectSelector";
import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { GatewayContext } from "@/gateway/store";
import { useBackCloses } from "@/hooks/useBackCloses";
import { useChatTrashCount } from "@/hooks/useChatTrashCount";
import { useSidebarLayoutValue } from "@/hooks/useSidebarLayoutValue";
import { PhonePanelSheet } from "@/mobile/PhonePanelSheet";
import { AccountIdentity } from "./account-panel/AccountPanelHead";
import { logoutOperatorSession } from "./account-panel/logout-session";
import { SidebarEmptyTrashDialog } from "./SidebarEmptyTrashDialog";
import { SidebarFrame, type SidebarPanel } from "./SidebarFrame";
import { SidebarNewChatPencil } from "./SidebarNewChatPencil";
import { SidebarNewChatRow } from "./SidebarNewChatRow";
import { SidebarPagesMenu } from "./SidebarPagesMenu";
import { SidebarRailCard } from "./SidebarRailCard";
import { SidebarAccountPanel, SidebarSettingsPanel } from "./SidebarRibbonPanels";
import { SidebarTitleRow } from "./SidebarTitleRow";
import { SidebarUserCard } from "./SidebarUserCard";
import { DRAWER_COLUMN } from "./drawer-rows";
import { SidebarRecentChats } from "./recent-chats/SidebarRecentChats";
import { useSidebarMenu } from "./useSidebarMenu";
import { useSidebarNavTree } from "./useSidebarNavTree";
import { useSidebarNavigation } from "./useSidebarNavigation";
import { useSidebarPageRows } from "./useSidebarPageRows";
import { useSidebarScopedAgent } from "./useSidebarScopedAgent";

export interface SidebarProps {
  presentation?: "desktop" | "drawer";
  onNavigate?: () => void;
}

type RibbonPanelId = "projects" | "settings" | "account";

/**
 * The left of the app: the app rail beside the list (default), or Compact Sidebar (the single-column sidebar without
 * the rail, keeping the two-line chat list, search box and quick filters). Both share Settings and his own panel
 * (`SidebarPanelHolder` on a computer, `PhonePanelSheet` over the Menu on a phone).
 */
export default function Sidebar({ presentation = "desktop", onNavigate }: SidebarProps = {}) {
  const drawer = presentation === "drawer";
  const compact = useSidebarLayoutValue() === "compact";
  const gateway = useContext(GatewayContext);
  const operator = useOperatorIdentity();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { setPeeking } = useSidebarCollapse();
  const trashCount = useChatTrashCount();
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  // Compact Sidebar's inline project picker, open in place below the title row.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  // Which panel or phone sheet is open. Clears at render time on any route change.
  const [openPanel, setOpenPanel] = useState<{ id: RibbonPanelId; path: string } | null>(null);
  if (openPanel && openPanel.path !== pathname) setOpenPanel(null);
  const [closingForNav, setClosingForNav] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const projectTriggerRef = useRef<HTMLElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<HTMLElement | null>(null);
  const { navAgents, navAgentsReady, scopedAgentId, scopedAgentName } = useSidebarScopedAgent();
  const menu = useSidebarMenu(drawer, compact);
  const ownPages = useSidebarPageRows();
  const { visibleNavItems, nav, navTree, navBadgeCounts, inboxBadge, activeFlowRuns } = useSidebarNavTree(presentation, ownPages.nodes);
  const showPinnedNewChat = visibleNavItems.some((item) => item.to === "/");
  const {
    hidden,
    navigateAfterSidebarReveal,
    handleSidebarRouteClick,
    handleSidebarNavigate,
    handleDesktopSidebarClickCapture,
  } = useSidebarNavigation({
    drawer,
    onNavigate,
    scopedAgentId,
    ...(compact ? { visibleNavItems, collapseMenus: menu.collapseMenus } : {}),
  });

  const activePanelId: RibbonPanelId | null =
    openPanel && (!compact || openPanel.id !== "projects") ? openPanel.id : null;
  const drawerProjectsOpen = drawer && !compact && activePanelId === "projects";

  useLayoutEffect(() => {
    if (activePanelId !== null) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (target && target.isConnected && !target.closest("[inert]")) {
      target.focus({ preventScroll: true });
    }
  }, [activePanelId]);

  const leave = () => {
    if (drawer) setClosingForNav(true);
    setOpenPanel(null);
    if (drawer) onNavigate?.();
    else setPeeking(false);
  };
  const togglePanel = (id: RibbonPanelId) => {
    setClosingForNav(false);
    setOpenPanel((current) => (current?.id === id ? null : { id, path: pathname }));
  };
  const focusTrigger = (trigger: RefObject<HTMLElement | null>) => {
    const el = trigger.current;
    if (!el) return;
    if (!el.closest("[inert]")) el.focus({ preventScroll: true });
    else pendingFocusRef.current = el;
  };
  const closePanel = (id: RibbonPanelId, returnFocus?: RefObject<HTMLElement | null>) => {
    setOpenPanel((current) => (current?.id === id ? null : current));
    if (returnFocus && !drawer) focusTrigger(returnFocus);
  };
  useBackCloses(drawerProjectsOpen, () => {
    closePanel("projects");
    projectTriggerRef.current?.focus({ preventScroll: true });
  });
  const pickFromPanel = (trigger: RefObject<HTMLElement | null>) => (to: string) => {
    if (to !== `${pathname}${search}`) navigate(to);
    leave();
    if (!drawer) focusTrigger(trigger);
  };

  const switchProject = useRailProjectSwitch({
    presentation,
    scopedAgentId,
    onShowChats: () => closePanel("projects"),
    onNavigate: leave,
  });

  const projectsList = (
    <ProjectList
      variant="panel"
      focusSearch={!drawer}
      onClose={() => closePanel("projects")}
      onNewProject={() => setCreateProjectOpen(true)}
      onSelectAll={() => {
        switchProject({ kind: "builtin", ref: "all", here: false });
        projectTriggerRef.current?.focus({ preventScroll: true });
      }}
      onSelectProject={(projectId) => {
        switchProject({ kind: "project", ref: projectId, here: false });
        if (drawer || !focusNewChatComposer(document)) {
          projectTriggerRef.current?.focus({ preventScroll: true });
        }
      }}
    />
  );

  let sidebarPanel: SidebarPanel | null = null;
  if (activePanelId === "projects" && !drawer) {
    sidebarPanel = {
      id: "projects",
      title: "Projects",
      onClose: (returnFocus) => closePanel("projects", returnFocus ? projectTriggerRef : undefined),
      triggerRef: projectTriggerRef,
      content: projectsList,
    };
  } else if (activePanelId === "settings") {
    sidebarPanel = {
      id: "settings",
      title: "Settings",
      onClose: (returnFocus) => closePanel("settings", returnFocus ? settingsTriggerRef : undefined),
      triggerRef: settingsTriggerRef,
      content: (
        <SidebarSettingsPanel
          nav={nav}
          activeFlowRuns={activeFlowRuns}
          onPick={pickFromPanel(settingsTriggerRef)}
          phone={drawer}
        />
      ),
    };
  } else if (activePanelId === "account") {
    sidebarPanel = {
      id: "account",
      title: "Your account",
      header: (
        <AccountIdentity
          userAvatar={<OperatorAvatarFace initialsClassName="text-sm" />}
          operatorName={operator.displayName}
          {...(operator.description ? { operatorDescription: operator.description } : {})}
        />
      ),
      onClose: (returnFocus) => closePanel("account", returnFocus ? accountTriggerRef : undefined),
      triggerRef: accountTriggerRef,
      content: (
        <SidebarAccountPanel
          operatorCardPath={operator.cardPath}
          onPick={pickFromPanel(accountTriggerRef)}
          onClose={() => closePanel("account", accountTriggerRef)}
          onHelp={leave}
          onLogout={() => logoutOperatorSession(gateway, leave)}
          phone={drawer}
        />
      ),
    };
  }

  const sheetPanel = drawer && (activePanelId === "settings" || activePanelId === "account") ? sidebarPanel : null;

  if (compact) {
    const navSection = (
      <SidebarPagesMenu
        navTree={navTree}
        badgeCounts={navBadgeCounts}
        renderRowWrapper={ownPages.renderPageRowWrapper}
        menu={menu}
        scopedAgentId={scopedAgentId}
        scopedAgentName={scopedAgentName}
        handleSidebarRouteClick={handleSidebarRouteClick}
      />
    );
    const userAvatar = <OperatorAvatarFace initialsClassName="text-[11px]" />;
    const compactPanel = activePanelId === "settings" || activePanelId === "account" ? activePanelId : null;
    const compactColumn = (
      <>
        <SidebarTitleRow
          drawer={drawer}
          onProjectPickerOpenChange={setProjectPickerOpen}
          navigateAfterSidebarReveal={navigateAfterSidebarReveal}
        />
        <div data-sidebar-below-project className={projectPickerOpen ? "hidden" : "contents"}>
          {showPinnedNewChat ? (
            <SidebarNewChatRow
              scopedAgentId={scopedAgentId}
              scopedAgentName={scopedAgentName}
              collapseMenus={menu.collapseMenus}
              handleSidebarRouteClick={handleSidebarRouteClick}
            />
          ) : null}
          <SidebarRecentChats
            agents={navAgents}
            agentsReady={navAgentsReady}
            onNavigate={handleSidebarNavigate}
            menuPulse={menu.menuPulse}
            onPickerActivity={menu.collapseNavSections}
            topContent={navSection}
            onSearchOpenChange={setChatSearchOpen}
          />
          <div data-sidebar-user-card-slot className={chatSearchOpen ? "hidden" : "contents"}>
            <SidebarUserCard
              drawer={drawer}
              userAvatar={userAvatar}
              operatorName={operator.displayName}
              {...(operator.description ? { operatorDescription: operator.description } : {})}
              trashCount={trashCount}
              activePanel={compactPanel}
              accountTriggerRef={accountTriggerRef}
              settingsTriggerRef={settingsTriggerRef}
              onOpenAccount={() => togglePanel("account")}
              onOpenSettings={() => togglePanel("settings")}
              setEmptyTrashOpen={setEmptyTrashOpen}
              navigateAfterSidebarReveal={navigateAfterSidebarReveal}
            />
          </div>
        </div>
      </>
    );

    return (
      <>
        {drawer ? (
          <>
            <aside
              data-sidebar-navigation-scope
              data-mobile-sidebar-drawer
              className={`flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground overscroll-contain ${DRAWER_COLUMN}`}
            >
              {compactColumn}
            </aside>
            <PhonePanelSheet panel={sheetPanel} closingForNavigation={closingForNav} />
          </>
        ) : (
          <SidebarFrame panel={sidebarPanel} hidden={hidden} onClickCapture={handleDesktopSidebarClickCapture}>
            {compactColumn}
          </SidebarFrame>
        )}

        {ownPages.dialogs}

        <SidebarEmptyTrashDialog open={emptyTrashOpen} onOpenChange={setEmptyTrashOpen} trashCount={trashCount} />
      </>
    );
  }

  const rail = (
    <ConnectedAppRail
      presentation={presentation}
      nav={nav}
      ownPages={ownPages.nodes}
      pages={ownPages.pages}
      pagesRead={ownPages.pagesRead}
      scopedAgentId={scopedAgentId}
      inboxBadge={inboxBadge}
      trashCount={trashCount}
      card={
        <SidebarRailCard
          presentation={presentation}
          panelOpen={activePanelId === "account"}
          triggerRef={accountTriggerRef}
          onOpenPanel={() => togglePanel("account")}
        />
      }
      activePanel={activePanelId}
      projectTriggerRef={projectTriggerRef}
      onProjectPress={() => togglePanel("projects")}
      settingsTriggerRef={settingsTriggerRef}
      onSettingsPress={() => togglePanel("settings")}
      onShowChats={() => closePanel("projects")}
      onEditPage={ownPages.editPage}
      onDeletePage={ownPages.requestDelete}
      onEmptyTrash={() => setEmptyTrashOpen(true)}
      onNavigate={leave}
    />
  );

  const drawerColumn = (
    <>
      {drawerProjectsOpen ? (
        <div
          data-drawer-projects-panel=""
          className="flex min-h-0 flex-1 flex-col bg-sidebar text-sidebar-foreground"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closePanel("projects");
            projectTriggerRef.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex h-12 shrink-0 items-center bg-sidebar pl-4 pr-14">
            <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground">
              Projects
            </h2>
          </div>
          {projectsList}
        </div>
      ) : null}
      {/* The chat list steps aside for the Projects list in the drawer: hidden, not unmounted. */}
      <div
        data-sidebar-below-project
        className={drawerProjectsOpen ? "hidden" : "flex min-h-0 flex-1 flex-col pt-12"}
      >
        <SidebarRecentChats agents={navAgents} agentsReady={navAgentsReady} onNavigate={onNavigate} />
      </div>
    </>
  );

  const desktopColumn = (
    <SidebarRecentChats
      agents={navAgents}
      agentsReady={navAgentsReady}
      onNavigate={onNavigate}
      topRowEnd={
        <SidebarNewChatPencil
          scopedAgentId={scopedAgentId}
          scopedAgentName={scopedAgentName}
          handleSidebarRouteClick={handleSidebarRouteClick}
        />
      }
    />
  );

  return (
    <>
      {drawer ? (
        <div className="flex h-full min-h-0">
          {rail}
          <aside
            data-sidebar-navigation-scope
            data-mobile-sidebar-drawer
            className={`flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-sidebar text-sidebar-foreground overscroll-contain ${DRAWER_COLUMN}`}
          >
            {drawerColumn}
          </aside>
          <PhonePanelSheet panel={sheetPanel} closingForNavigation={closingForNav} />
        </div>
      ) : (
        <SidebarFrame
          rail={{ width: RAIL_STRIP_PX.desktop, content: rail }}
          panel={sidebarPanel}
          hidden={hidden}
          onClickCapture={handleDesktopSidebarClickCapture}
        >
          {desktopColumn}
        </SidebarFrame>
      )}

      {ownPages.dialogs}

      {createProjectOpen ? <CreateProjectDialog open onOpenChange={setCreateProjectOpen} /> : null}
      <SidebarEmptyTrashDialog open={emptyTrashOpen} onOpenChange={setEmptyTrashOpen} trashCount={trashCount} />
    </>
  );
}
