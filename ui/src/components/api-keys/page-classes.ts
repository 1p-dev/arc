/**
 * The LLM Endpoints and API keys pages' buttons and rows, one class each so a
 * row of buttons shares a height and a baseline (ui-design): the toolbar's h-8
 * and text-xs on desktop (including narrow windows), and a 44px press on touch devices.
 */
export const KEYS_ACTION_BUTTON_CLASS = "h-8 gap-1.5 px-3 text-xs [@media(pointer:coarse)]:h-11";

/** A row on a section's surface: its padding, and the rounding that keeps a highlight inside the surface. */
export const KEYS_ROW_CLASS = "px-4 py-3.5 first:rounded-t-xl last:rounded-b-xl sm:px-5";

/** A row's line of facts: small, muted, spaced rather than dotted, wrapping on a phone rather than cut off. */
export const KEYS_META_CLASS = "flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground";
