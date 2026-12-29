/** The gap between the column's edge and the panel, and round its other sides, on a desktop (the mockup's 8px). */
export const PANEL_GAP_PX = 8;
/** The panel's corner on a desktop: `rounded-[20px]` in AccountPanel. */
const CORNER_PX = 20;
/** Half of the nub's 20px base. */
const NUB_HALF_PX = 10;
/** How far the nub extends left of the panel's left edge (`AccountPanelNub`: 9px to its tip), so the tip touches the rail's line. */
export const PANEL_NUB_REACH_PX = 9;

export interface AccountPanelPlace {
  /** The right edge of the column the panel slides out from, where the dimmed page starts. */
  edge: number;
  /** The panel's left side. */
  left: number;
  /** How far below the panel's top the nub's point stands, or null for a panel without one. */
  nub: number | null;
}

/**
 * Where the panel stands on a desktop: clear of the app rail's right hairline with the nub's tip touching that line,
 * matching every menu on the rail, or else beside the sidebar its trigger is in. From the rail it has the menus' nub,
 * at the middle of the entry. In a window too low for that, where the point would leave the panel's straight side for
 * its rounded corner or the entry is off the screen, there is no nub: one that points beside the entry says something
 * wrong.
 */
export function accountPanelPlace(trigger: HTMLElement | null, windowHeight: number): AccountPanelPlace {
  const column = trigger?.closest("[data-app-rail], [data-sidebar-navigation-scope]");
  if (!trigger || !column) return { edge: 0, left: PANEL_GAP_PX, nub: null };
  const edge = Math.round(column.getBoundingClientRect().right);
  if (!column.hasAttribute("data-app-rail")) return { edge, left: edge + PANEL_GAP_PX, nub: null };
  const entry = trigger.getBoundingClientRect();
  const nub = (entry.top + entry.bottom) / 2 - PANEL_GAP_PX;
  const clear = CORNER_PX + NUB_HALF_PX;
  const panelHeight = windowHeight - 2 * PANEL_GAP_PX;
  const left = edge + PANEL_NUB_REACH_PX;
  return { edge, left, nub: nub >= clear && nub <= panelHeight - clear ? nub : null };
}
