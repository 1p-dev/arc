/**
 * The box a portalled popup must stay inside, for Radix's `collisionBoundary`.
 *
 * Radix keeps a menu, a submenu or a popover inside the viewport. In the Easy
 * Rider side panel that is not enough: the panel is a 460 px column, and when
 * its page is shown inside a wider window (the panel's route in an ordinary
 * browser, the local dev server) a submenu that flips off a menu at the
 * panel's right edge is pushed out past the panel's LEFT edge, over whatever
 * is beside it (operator, 2026-09-13: "the popups get pushed off the side,
 * they should not, they should just overlap the menu if needed"). Handing
 * Radix the panel itself as the boundary makes its shift step keep the popup
 * inside the column, which is the overlap the operator asked for, and in the
 * companion's own window (where the column is the viewport) changes nothing.
 *
 * Null everywhere else, so the site keeps Radix's default. Read at render,
 * so a menu opened in the panel and one opened on the site never share an
 * answer.
 */
export function popupCollisionBoundary(): Element | null {
  if (typeof document === "undefined") return null;
  if (document.documentElement.getAttribute("data-presentation") !== "sidebar") return null;
  return document.querySelector('div[data-presentation="sidebar"]');
}

/**
 * How far a submenu is drawn back over its parent when it cannot sit beside
 * it, in px: past the parent's inner edge by everything but this much, so a
 * strip of the parent stays visible and the pointer's way back is obvious.
 */
export const SUBMENU_PARENT_STRIP_PX = 32;

/** Breathing room a submenu keeps from the boundary's edge, in px. */
const SUBMENU_EDGE_PADDING_PX = 8;

/**
 * Where a submenu goes, as an offset from its parent's edge for Radix's
 * `sideOffset`: 0 to sit beside the parent when either side of the boundary
 * has room for it, and otherwise negative, pulling it back over the parent by
 * all but a strip of the parent's width so Radix can pick whichever side then
 * fits. Pure, for the tests; `useSubmenuOverlap` in ui/dropdown-menu.tsx feeds
 * it the measured boxes.
 */
export function submenuOverlap(
  submenuWidth: number,
  parent: { left: number; right: number; width: number },
  bound: { left: number; right: number },
): number {
  const room = Math.max(bound.right - parent.right, parent.left - bound.left) - SUBMENU_EDGE_PADDING_PX;
  if (submenuWidth <= room) return 0;
  const pull = parent.width - SUBMENU_PARENT_STRIP_PX;
  return pull > 0 ? -pull : 0;
}
