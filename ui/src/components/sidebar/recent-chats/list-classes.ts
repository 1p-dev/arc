/**
 * The chat list's headings, shared by the Pinned block, the Folders heading
 * and the day groups so they cannot drift apart. They are the demo's
 * `.recents-head` (planning/ui-shell/shell-mock.html, B37 and B38), one step
 * larger at the operator's ask (B59): 12px medium sentence case in the muted tone, 10px above and 4px
 * below, starting on the rows' 9px inset. No rule line and no capitals.
 */

/** The sticky header row: the heading at the left, any toggle at the right. */
export const SIDEBAR_GROUP_HEADER = "flex items-center gap-2 bg-sidebar px-[9px] pb-1 pt-2.5";

/** The heading's own text (Pinned, Folders, Today, "Sat, Oct 10"). */
export const SIDEBAR_GROUP_HEADING =
  "whitespace-nowrap text-xs font-medium leading-4 tracking-[0.01em] text-muted-foreground transition-colors hover:text-foreground";

/** A heading's quiet toggle (Pinned's Show, Folders' All), muted 11px text. */
export const SIDEBAR_GROUP_TOGGLE =
  "flex items-center gap-0.5 whitespace-nowrap text-xs font-normal leading-4 text-muted-foreground transition-colors hover:text-foreground";
