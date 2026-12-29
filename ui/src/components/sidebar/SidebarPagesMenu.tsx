import { useCallback, useRef, type ComponentProps, type MouseEvent as ReactMouseEvent } from "react";
import { useLocation } from "react-router-dom";
import { useInboxRowToList } from "@/components/inbox-unified/inbox-back";
import NavMenu from "@/components/nav/NavMenu";
import type { NavNode } from "@/components/nav/nav-tree";
import { useSession } from "@/contexts/SessionContext";
import { isNewChatPath } from "./nav-items";
import type { SidebarMenu } from "./useSidebarMenu";
import type { SidebarNavigation } from "./useSidebarNavigation";

export interface SidebarPagesMenuProps {
  /** The rows and their counts (`useSidebarNavTree`). */
  navTree: NavNode[];
  badgeCounts: ComponentProps<typeof NavMenu>["badgeCounts"];
  renderRowWrapper: ComponentProps<typeof NavMenu>["renderRowWrapper"];
  menu: SidebarMenu;
  scopedAgentId: string | null;
  scopedAgentName: string | null;
  handleSidebarRouteClick: SidebarNavigation["handleSidebarRouteClick"];
}

/**
 * The menu of pages (Inbox, Dashboard, Manage and the person's own), passed into SidebarRecentChats as topContent so
 * the menu scrolls away before the search box and filters pin at the top of the chat list scroller.
 */
export function SidebarPagesMenu({
  navTree,
  badgeCounts,
  renderRowWrapper,
  menu,
  scopedAgentId,
  scopedAgentName,
  handleSidebarRouteClick,
}: SidebarPagesMenuProps) {
  const location = useLocation();
  const { resetChat } = useSession();
  const { openMenu, toggleMenu, openSection, collapseMenus } = menu;
  const isNewChatActive = isNewChatPath(location.pathname);

  const navLeafActive = useCallback(
    (node: NavNode) => (node.to === "/" ? isNewChatActive : undefined),
    [isNewChatActive],
  );

  const navDestination = useCallback(
    (node: NavNode) => (node.to === "/" && scopedAgentId ? `/chat/${scopedAgentId}` : node.to),
    [scopedAgentId],
  );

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
    event: ReactMouseEvent<HTMLAnchorElement>,
    node: NavNode,
    destination: string,
  ) => {
    if (node.key === "inbox" && inboxEntryToListRef.current(event)) {
      event.preventDefault();
      return;
    }
    // A section that is also a page (Dashboard): away from its page, go there and open the section;
    // already on its page, toggle the section open or shut.
    if (node.children?.length) {
      if (node.to !== undefined && location.pathname === node.to) {
        toggleMenu(node.key);
      } else {
        openSection(node.key);
      }
    }
    handleSidebarRouteClick(event, destination, node.to === "/" ? "chat" : "page", () => {
      if (node.to === "/") resetChat(scopedAgentId ?? undefined);
      // Collapse only for a standalone top-level item so an open section does
      // not linger when navigating away, without flickering on child clicks.
      const topLevel = navTree.some((candidate) => candidate.key === node.key);
      if (topLevel && !node.children) collapseMenus();
    });
  }, [collapseMenus, handleSidebarRouteClick, location.pathname, navTree, openSection, resetChat, scopedAgentId, toggleMenu]);

  return (
    <nav data-sidebar-nav className="shrink-0 space-y-px px-2 pt-px">
      {/* "New chat" renders as the pinned SidebarNewChatRow above the scroller on desktop so it stays visible while scrolling. */}
      <NavMenu
        tree={navTree}
        pathname={location.pathname}
        openKey={openMenu}
        onToggle={toggleMenu}
        onNavigate={handleNavMenuClick}
        isLeafActive={navLeafActive}
        destinationFor={navDestination}
        renderLabelSuffix={navLabelSuffix}
        renderRowWrapper={renderRowWrapper}
        badgeCounts={badgeCounts}
        shape="row"
      />
    </nav>
  );
}
