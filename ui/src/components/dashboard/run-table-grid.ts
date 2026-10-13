// The run table's column grid, on its own so another table (the Flows runs,
// Scheduled history) can draw the same heading row and rows without importing
// a component module. Below `md` a row folds to name and time over a
// full-width bar (RunTable.tsx places the cells).
export const RUN_TABLE_GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_auto_2rem] items-center gap-x-3 gap-y-2.5 md:grid-cols-[2rem_minmax(9rem,1.15fr)_minmax(13rem,2fr)_5.5rem_6rem_2rem] md:gap-x-4";

/** Opaque fills (ruling 4: no alpha under text): muted mixed into the card. */
export const RUN_TABLE_HEADER_FILL = "bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))]";
export const RUN_TABLE_ROW_HOVER =
  "hover:bg-[color-mix(in_srgb,hsl(var(--muted))_55%,hsl(var(--card)))] focus-within:bg-[color-mix(in_srgb,hsl(var(--muted))_55%,hsl(var(--card)))]";
