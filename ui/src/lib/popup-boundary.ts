/**
 * The box a portalled popup must stay inside, for Radix's `collisionBoundary`.
 *
 * Radix keeps a menu, a submenu or a popover inside the viewport. In the Player One
 * Sidekick side panel that is not enough: the panel is a 460 px column, and when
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

