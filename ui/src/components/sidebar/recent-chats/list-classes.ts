/**
 * The chat list's headings, shared by the Pinned block, the Folders heading
 * and the day groups so they cannot drift apart. They are the demo's
 * `.recents-head` (private-repo/1p/plans/ui-shell/details/shell-mock.html, B37 and B38), one step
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

/**
 * Keyboard focus on a row's hover dots (a chat row's, a folder's): the global
 * ring (`--focus-ring`, 2px, solid) drawn round the dots' own circle, not round
 * the whole fade-in strip the button covers, so it stays inside the row where
 * the sticky headings cannot cut it. The button itself draws no outline. It
 * had none at all, and the dots fading in on a strip barely apart from the
 * row were the only cue that it held focus, after Escape too.
 */
export const SIDEBAR_ROW_DOTS_FOCUS =
  "outline-none [&:focus-visible>span]:outline [&:focus-visible>span]:outline-2 [&:focus-visible>span]:outline-offset-1 [&:focus-visible>span]:outline-[hsl(var(--focus-ring))]";
