/**
 * The look the Admin hub pages and the Overview share (operator, 2026-11-15,
 * the hub mockups A and C): white tiles lifted off the page on the surface
 * tier, rising a tier on hover; a recessed track in the Admin menu's own
 * ground (--admin-surface) under the page list and the Overview's panels; and
 * the icon's chip a step off its tile (--tile-chip).
 */

/** Every tile: a link the size of the tile, lifted, with the site's ring for the keyboard. */
export const TILE_BASE =
  "flex bg-card text-foreground shadow-surface transition-shadow duration-150 hover:shadow-raised";

/**
 * A hub page's tile: room for the icon, the name, its line and a live hint,
 * stacked from 640px; on a phone a row, the icon beside the words.
 */
export const HUB_TILE = `${TILE_BASE} flex-row items-start gap-3.5 rounded-xl p-4 sm:min-h-[212px] sm:flex-col sm:gap-4 sm:p-5`;

/** An Overview panel's tile: the same parts, smaller. */
export const OVERVIEW_TILE = `${TILE_BASE} flex-row items-start gap-3 rounded-lg p-3 sm:min-h-[168px] sm:flex-col sm:gap-2.5 sm:p-3.5`;

/** The icon's chip on a tile. */
export const TILE_CHIP = "flex shrink-0 items-center justify-center bg-[hsl(var(--tile-chip))] text-sidebar-foreground";

/** The recessed track: the hub's page list, the Overview's panels. */
export const HUB_WELL = "bg-[hsl(var(--admin-surface))]";

/** A row on the well: no fill at rest, the menu's hover step under the pointer. */
export const WELL_ROW =
  "flex items-center rounded-[10px] text-foreground transition-colors duration-150 hover:bg-[hsl(var(--admin-surface-hover))]";

/** A small heading over a group of tiles or rows. */
export const HUB_LABEL = "text-[13px] font-semibold leading-snug text-muted-foreground";
