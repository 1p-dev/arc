import { useContext, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AppRailPageList } from "@/components/app-rail/AppRailPageList";
import { ConnectedAppRail } from "@/components/app-rail/ConnectedAppRail";
import { appRailListedEntry, type AppRailListed } from "@/components/app-rail/app-rail-entries";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { OperatorAvatarFace } from "@/components/OperatorAvatar";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { GatewayContext } from "@/gateway/store";
import { useChatTrashCount } from "@/hooks/useChatTrashCount";
import { useSidebarLayoutValue } from "@/hooks/useSidebarLayoutValue";
import { SidebarEmptyTrashDialog } from "./SidebarEmptyTrashDialog";
import { SidebarFrame } from "./SidebarFrame";
import { SidebarNewChatPencil } from "./SidebarNewChatPencil";
import { SidebarNewChatRow } from "./SidebarNewChatRow";
import { SidebarPagesMenu } from "./SidebarPagesMenu";
import { SidebarRailCard } from "./SidebarRailCard";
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

/**
 * The left of the app: the app rail beside the list (default), or Compact Sidebar (the single-column sidebar without
 * the rail, keeping the two-line chat list, search box and quick filters).
 */
export default function Sidebar({ presentation = "desktop", onNavigate }: SidebarProps = {}) {
  const drawer = presentation === "drawer";
  const compact = useSidebarLayoutValue() === "compact";
  const gateway = useContext(GatewayContext);
  const operator = useOperatorIdentity();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { setPeeking } = useSidebarCollapse();
  const trashCount = useChatTrashCount();
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  // The desktop column's project picker, open in place, fills the column.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  // What the drawer lists beside the rail, once a press on the rail has said so. It goes with the drawer when it closes.
  const [listed, setListed] = useState<AppRailListed>(null);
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
  const leave = () => (drawer ? onNavigate?.() : setPeeking(false));
  const pagesOf = !compact && drawer ? appRailListedEntry({ nav, pathname, activeFlowRuns }, listed) : null;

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
    const compactColumn = (
      <>
        <SidebarTitleRow
          drawer={drawer}
          compact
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
            className={`flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground overscroll-contain ${DRAWER_COLUMN}`}
          >
            {compactColumn}
          </aside>
        ) : (
          <SidebarFrame hidden={hidden} onClickCapture={handleDesktopSidebarClickCapture}>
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
      activeFlowRuns={activeFlowRuns}
      trashCount={trashCount}
      card={<SidebarRailCard presentation={presentation} onNavigate={leave} />}
      listed={listed}
      onListed={setListed}
      onEditPage={ownPages.editPage}
      onDeletePage={ownPages.requestDelete}
      onEmptyTrash={() => setEmptyTrashOpen(true)}
      onNavigate={leave}
    />
  );

  const column = (
    <>
      <SidebarTitleRow drawer={drawer} onProjectPickerOpenChange={setProjectPickerOpen}>
        {/* The drawer has no New chat: the bottom bar's Chat tab starts one. */}
        {drawer ? null : (
          <SidebarNewChatPencil scopedAgentId={scopedAgentId} scopedAgentName={scopedAgentName} handleSidebarRouteClick={handleSidebarRouteClick} />
        )}
      </SidebarTitleRow>
      {pagesOf ? (
        <AppRailPageList
          entry={pagesOf}
          onOpenPage={(page) => {
            if (page.to !== pathname) navigate(page.to);
            leave();
          }}
        />
      ) : null}
      {/* The chat list steps aside for the desktop column's open project picker and for a list of pages in the drawer:
          hidden, not unmounted. Mounted once, in every state (B29), it never refetches and never jerks. `contents`
          leaves it the column's own child the rest of the time. */}
      <div data-sidebar-below-project className={projectPickerOpen || pagesOf ? "hidden" : "contents"}>
        <SidebarRecentChats agents={navAgents} agentsReady={navAgentsReady} onNavigate={onNavigate} />
      </div>
    </>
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
            {column}
          </aside>
        </div>
      ) : (
        <SidebarFrame rail={{ width: RAIL_STRIP_PX.desktop, content: rail }} hidden={hidden} onClickCapture={handleDesktopSidebarClickCapture}>
          {column}
        </SidebarFrame>
      )}

      {ownPages.dialogs}

      <SidebarEmptyTrashDialog open={emptyTrashOpen} onOpenChange={setEmptyTrashOpen} trashCount={trashCount} />
    </>
  );
}
