import {
  MAIN_NAV,
  navTreeForPresentation,
  openGroupForPath,
  type NavNode,
} from "@/components/nav/nav-tree";

/** localStorage key for the main menu's open section. Admin keeps its own. */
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

/**
 * A chat-surface path shows a BLANK chat unless its /chat/* splat is a session:
 * `agent/<id>/aa/<uuid>` -- >=3 segments starting "agent" (Index.tsx's
 * disambiguation rule). Bare /chat and single-segment /chat/<agent-id> are
 * still new chats.
 */
export function isNewChatPath(pathname: string): boolean {
  if (pathname === "/" || pathname === "/chat") return true;
  if (!pathname.startsWith("/chat/")) return false;
  const segments = pathname.slice("/chat/".length).split("/").filter(Boolean);
  return !(segments[0] === "agent" && segments.length >= 3);
}

export function sessionKeyFromChatPath(pathname: string): string | null {
  if (!pathname.startsWith("/chat/")) return null;
  const segments = pathname.slice("/chat/".length).split("/").filter(Boolean);
  return segments[0] === "agent" && segments.length >= 3 ? segments.join(":") : null;
}
