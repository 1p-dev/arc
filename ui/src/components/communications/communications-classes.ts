/**
 * The Admin › Communications pages drawn as one family (Phone lines and
 * Webhooks, after the Fold Community page): one size for every action button
 * so a row of them shares a height and a baseline (ui-design), the row every
 * list draws on its section's one surface, and the small icon buttons beside
 * an address. Each takes a 44 px press on a phone and the toolbar's h-8 from
 * 640px.
 */
export const COMMS_ACTION_BUTTON_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";

/** A row on a `SECTION_LIST_CLASS` surface: what it is on the left, its actions on the right (under it until `lg`). */
export const COMMS_ROW_CLASS =
  "grid gap-3 px-4 py-4 first:rounded-t-xl last:rounded-b-xl sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-6";

/** A row's actions: under the row until `lg`, then at its right. */
export const COMMS_ROW_ACTIONS_CLASS = "flex flex-wrap items-center gap-2 lg:flex-nowrap lg:items-start lg:justify-end";

/** A button among a row's actions: the buttons share a phone's row evenly, and keep their own widths from 640px. */
export const COMMS_ROW_BUTTON_CLASS = `${COMMS_ACTION_BUTTON_CLASS} flex-1 sm:flex-none`;

export const COMMS_ICON_BUTTON_CLASS =
  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:text-foreground sm:h-7 sm:w-7";
