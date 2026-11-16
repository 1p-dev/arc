import { cn } from "@/lib/utils";

// The rows take their columns from the room the page gives them, not from the
// viewport (ui-responsive): beside a pinned sidebar a 1024px window leaves the
// page about 640px, where the fixed columns would crush the task's name, and
// below that they would push the row wider than the page. The page's wrapper
// is the `bg-tasks` size container; under 52rem of it each row stacks, with
// each cell's label shown. The variant is spelled out in every class, since
// Tailwind only builds the classes it finds written whole.
//
// Every row is a grid of its own, so the heading row and the task rows share
// their columns only because every track has a fixed width: an `auto` controls
// track sized itself to each row's buttons (Pause, Resume, or "Can't be
// paused", beside Run now), and the fraction column before it took what was
// left, so How often, Last run and Next run moved from row to row and away from
// their headings. 12rem holds the widest pair, "Can't be paused" and Run now
// (183px in Inter).
export const ROW_GRID =
  "grid grid-cols-1 gap-x-4 gap-y-1.5 [@container_bg-tasks_(min-width:52rem)]:grid-cols-[minmax(0,1fr)_8.5rem_8rem_8rem_12rem] [@container_bg-tasks_(min-width:52rem)]:items-start";

/** A row's inset on the list's surface, wider once the room has space for it. */
export const ROW_INSET = "px-4 [@container_bg-tasks_(min-width:40rem)]:px-5";

export const CELL_LABEL =
  "text-[10px] font-medium uppercase tracking-wide text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:sr-only";

// A control the operator cannot use right now stays focusable and says so
// (`aria-disabled`), rather than taking `disabled`: a focused button that turns
// disabled drops focus to the page, and a keyboard user who pressed Pause would
// start again from the top instead of landing on Resume.
const HELD = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

// The row's buttons keep the compact h-8 look, and on a touch screen an
// invisible layer inside each takes a press 6px above and below it, to the
// 44px a finger needs (dev-skills/ui-responsive), so a tap meant for Run now
// that lands just off it does not miss. The layer is placed from inside the
// 1px outline, hence 7px. Not sideways: the buttons are 8px apart.
export const ROW_BUTTON = cn("relative h-8 text-xs", HELD);
export const TOUCH_REACH = "absolute inset-x-0 -inset-y-[7px] hidden [@media(pointer:coarse)]:block";

// "Can't be paused" reads as the plain words it was, with a dotted underline
// saying a press explains it. It is as tall as the row's buttons, so the same
// layer takes a finger's press to 44px, and the global focus ring draws round it.
export const NOT_PAUSABLE_BUTTON =
  "relative inline-flex h-8 items-center rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground";

// A task's description: its own row across every column once the columns
// appear (operator, 2026-10-18), so a long one no longer stretches the name
// cell; on a phone it stays where the source order puts it, under the name.
// Pinned to the second grid row, so the four cells after it in source order
// still fill the first row beside the name.
export const DESCRIPTION =
  "text-xs italic text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:col-span-5 [@container_bg-tasks_(min-width:52rem)]:row-start-2";

// A held control's reason, under the controls: across the whole row, set to its
// right, where the controls are, once the row has its columns. No display class,
// which would beat the `hidden` attribute.
export const REASON_NOTE =
  "text-xs text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:col-span-5 [@container_bg-tasks_(min-width:52rem)]:text-right";
