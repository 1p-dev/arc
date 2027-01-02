/**
 * How close the one-line rows sit in the phone's drawer: 36px a row, in one place for every part that draws such rows.
 * A phone's rows are read as a list, and 44px each spread them too far apart.
 */

/** The height of a one-line row in the drawer. */
export const DRAWER_ROW = "min-h-9";

/** The same height for a row that is drawn on a computer too and grows only under a finger. */
export const COARSE_ROW = "[@media(pointer:coarse)]:min-h-9";

/** The reach of a two-line row's menu dots under a finger, not a row's height. */
export const COARSE_ROW_DOTS_HEIGHT = "[@media(pointer:coarse)]:h-11";

/**
 * What the drawer's column asks of the parts in it, by their marks:
 * - a row takes the height above, and a button inside a row fills the row: its reach is 44px wide and never taller than
 *   the row, so it can't take a press meant for the next one;
 * - a heading (Pinned, Folders, a day) is 40px. Its buttons are 44px wide whatever their word, so the word stands at the
 *   button's outer edge: a heading's where the rows' titles start, a toggle's where the rows end;
 * - every other control, in the title row and at the foot, keeps the 44px too.
 */
export const DRAWER_COLUMN = [
  "[&_[data-sidebar-touch-target]]:min-h-11 [&_[data-sidebar-touch-target]]:min-w-11",
  "[&_[data-sidebar-navigation-row]]:min-h-9 [&_[data-sidebar-navigation-row]_[data-sidebar-touch-target]]:min-h-0",
  "[&_[data-push-header]]:min-h-10 [&_[data-push-header]]:pb-0 [&_[data-push-header]]:pt-1 [&_[data-push-header]_[data-sidebar-touch-target]]:min-h-9",
  "[&_[data-push-header]_[data-sidebar-touch-target]]:justify-end [&_[data-push-header]_[data-sidebar-touch-target]]:text-left",
].join(" ");
