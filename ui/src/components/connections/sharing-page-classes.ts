/**
 * The Sharing page's own classes, one owner each so every tab draws the same
 * row, button, field and form (dev-skills ui-design and ui-surfaces).
 *
 * A row sits on its section's one surface (`SECTION_LIST_CLASS`) with a
 * hairline to the next, never a box of its own: what it is on the left, its
 * actions on the right from `lg`, under it before that, where they share the
 * row evenly on a phone.
 */

/** Every action on the page: the toolbar's h-8 and text-xs from 640px, a 44px press on a phone. */
export const SHARING_ACTION_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";

/** One row on a section's surface. */
export const SHARING_ROW_CLASS =
  "grid gap-3 px-4 py-4 first:rounded-t-xl last:rounded-b-xl sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-x-6";

/** A row's actions: halves of the row on a phone, their own widths from 640px, at the right from `lg`. */
export const SHARING_ROW_ACTIONS_CLASS =
  "grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center lg:justify-end lg:self-start";

/** A row's leading picture or kind icon. */
export const SHARING_ROW_FACE_CLASS = "h-9 w-9 shrink-0 rounded-full object-cover [corner-shape:round]";

/** A form on the page (publish, ask, join): one surface card holding its fields. */
export const SHARING_FORM_CLASS = "space-y-4 rounded-xl bg-card p-4 shadow-surface sm:p-5";

/** A text field on the page, at the row's height. */
export const SHARING_INPUT_CLASS = "h-11 w-full rounded-lg bg-card text-sm sm:h-8 sm:text-xs";

/** A native select on the page, drawn as the text fields are. */
export const SHARING_SELECT_CLASS =
  "h-11 min-w-0 max-w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:text-xs";

/** A field's label. */
export const SHARING_LABEL_CLASS = "text-xs font-medium text-foreground";

/** A field's help line. */
export const SHARING_HINT_CLASS = "text-xs text-muted-foreground";

/** The space between a tab's sections, and inside one between its header and its rows. */
export const SHARING_TAB_CLASS = "space-y-12";
export const SHARING_SECTION_CLASS = "space-y-5";

/**
 * One share on "Shared now" (`ShareRow`): its kind icon, a title with at most
 * one chip and one meta line, and its actions. A single line on a desktop; on a
 * phone the actions drop under the text and take the full width.
 */
export const SHARE_ROW_CLASS =
  "grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-3 px-4 py-3.5 first:rounded-t-xl last:rounded-b-xl sm:px-5 md:grid-cols-[auto_minmax(0,1fr)_auto] md:gap-x-4";

/** A share row's actions: under the text on a phone, at the right from `md`. */
export const SHARE_ROW_ACTIONS_CLASS = "col-span-2 flex flex-wrap items-center gap-2 md:col-span-1 md:justify-end";
