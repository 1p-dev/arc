/**
 * The Engram page's shared shapes, so its three tabs read as one family and a
 * row of buttons shares one height and baseline (ui-design): the toolbar's h-8
 * and text-xs from 640px, and a 44px press on a phone.
 */
export const ENGRAM_ACTION_BUTTON_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";

/** A number field or a select in a row: 44px on a phone, the toolbar's h-8 from 640px. */
export const ENGRAM_FIELD_CLASS = "h-11 text-xs tabular-nums sm:h-8";

/** One row on a section's surface: the same gutters on every list of the page. */
export const ENGRAM_ROW_CLASS = "px-4 py-4 sm:px-5";

/** A name that links to its Memory Space: a 24px press on a touch screen (WCAG 2.5.8). */
export const ENGRAM_NAME_LINK_CLASS =
  "min-w-0 break-words rounded-sm text-sm font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:leading-6";

/** A row's meta line: short facts side by side, wrapping on a phone. */
export const ENGRAM_META_CLASS = "flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground";

/** Words in the warning tone's text shade, for a pause or a fault note in a row. */
export const ENGRAM_WARNING_TEXT_CLASS = "text-xs text-[hsl(var(--tone-warning-fg))]";
