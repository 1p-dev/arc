// Shared layered-surface classes for the Admin model and rule list rows
// (ui-surfaces: no 1px borders around a row, opaque fills instead of alpha
// under text). One card holds every row; a row's own state -- primary,
// hovered, dragged, drop target -- is a fill or a divider, never a border
// box. Mirrors the dashboard run table's run-table-grid.ts.
export const MODEL_LIST_CONTAINER = "overflow-hidden rounded-2xl bg-card shadow-surface";
export const MODEL_ROW_DIVIDER = "border-t border-border first:border-t-0";

export const MODEL_ROW_HOVER_FILL =
  "hover:bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))] focus-within:bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))]";
export const MODEL_ROW_PRIMARY_FILL = "bg-[color-mix(in_srgb,hsl(var(--primary))_7%,hsl(var(--card)))]";
export const MODEL_ROW_DRAG_OVER_FILL = "bg-[color-mix(in_srgb,hsl(var(--primary))_12%,hsl(var(--card)))]";
export const MODEL_ROW_DRAGGING_FILL =
  "opacity-40 bg-[color-mix(in_srgb,hsl(var(--muted))_35%,hsl(var(--card)))]";

// A grid of selectable model tiles (ModelChoiceList): flat tiles with no
// border, ring or tint on a shared card track; the selected tile lifts a
// tier (the shadow means selected), hover is a tone step that never looks
// like the card (ui-surfaces, "A row of large tiles").
export const MODEL_TILE_HOVER_FILL =
  "enabled:hover:bg-[color-mix(in_srgb,hsl(var(--muted))_40%,hsl(var(--card)))]";
export const MODEL_TILE_SELECTED = "shadow-raised";
