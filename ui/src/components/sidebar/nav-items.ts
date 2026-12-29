import { MAIN_NAV, navTreeForPresentation, openGroupForPath, type NavNode } from "@/components/nav/nav-tree";

export { isNewChatPath, sessionKeyFromChatPath } from "@/lib/chat-routes";

/** localStorage key for the main menu's open section in Compact Sidebar. Admin keeps its own. */
export const OPEN_MENU_KEY = "aa:openMenu";

/** The nav rows this presentation shows. The drawer drops the rows the mobile bottom bar already carries. */
export function sidebarNavItemsForPresentation(
  presentation: "desktop" | "drawer",
): readonly NavNode[] {
  return navTreeForPresentation(MAIN_NAV, presentation);
}

/** Accordion state implied by the current route before any manual toggles. */
export function sidebarMenuStateForPath(pathname: string): { openMenu: string | null } {
  return { openMenu: openGroupForPath(MAIN_NAV, pathname) };
}
