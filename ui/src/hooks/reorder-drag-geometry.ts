/**
 * The measuring half of useReorderDrag: where a pointer is in a list of rows,
 * and, for a list with drop zones, which zone and where in it. Pure DOM
 * geometry, no state.
 */

/** Marks a reorderable row for debugging/CSS; the drop target itself is found
 *  from each row's registered element (see `itemProps`' `ref`), not this
 *  attribute -- a point-based hit test went dead between rows and inside the
 *  lifted, pointer-events-none dragged row, which is what made the target
 *  hard to land on. */
export const ITEM_ATTR = "data-reorder-item";

/** A place a row can be dropped: the zone it is in, and its index there counted after the dragged row has left. */
export type ReorderDrop = { zone: string; index: number };

export type ActiveRow = { index: number; rect: DOMRect };

/** Nearest ancestor that actually scrolls vertically, if any. */
export function scrollParentOf(el: Element | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      node.scrollHeight > node.clientHeight
    ) {
      return node;
    }
  }
  return null;
}

/** Nearest row to a viewport Y, among this hook's OWN registered items --
 *  never null while any are registered, so the gap between two provider
 *  groups or the sliver of a divider is still a valid, easy drop target
 *  instead of a dead zone the old point-based hit test (elementFromPoint,
 *  which finds nothing between rows) dropped the target in. X is ignored
 *  on purpose: this is a vertical list, and a touch drifting a few px
 *  sideways should not lose the row it is over. */
export function nearestItem(
  items: Map<number, HTMLElement>,
  y: number,
  active: ActiveRow | null,
): number | null {
  let best: number | null = null;
  let bestDistance = Infinity;
  for (const [index, el] of items) {
    // The dragged row's own LIVE rect follows the pointer (it is translated
    // to), so at its live position it would always win at distance 0 --
    // against itself, forever, which is the "drag that will not drop" bug
    // this whole rect-based lookup exists to fix. Its rect from BEFORE the
    // drag started stands in instead, so landing back where it started
    // still correctly resolves to itself (a no-op drop), rather than being
    // excluded outright and forced onto a neighbour it was never over.
    const rect = index === active?.index ? active.rect : el.getBoundingClientRect();
    const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}


/**
 * The zone under a viewport Y: the one whose box holds it, else the nearest by
 * vertical distance, so a drop never falls in a dead gap between zones. A zone
 * is a whole list, so the whole of it is the place to drop.
 */
function zoneAt(zones: Map<string, HTMLElement>, y: number): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const [id, el] of zones) {
    const rect = el.getBoundingClientRect();
    const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = id;
    }
  }
  return best;
}

/**
 * Where a row dropped at viewport Y lands, for a list drawn as zones: the zone
 * (see `zoneAt`) and the index among its rows, which is how many of them, the
 * dragged one excluded, sit wholly above the pointer's mid-line. The rows
 * found are the zone's elements carrying `ITEM_ATTR`.
 */
export function resolveDrop(zones: Map<string, HTMLElement>, y: number, activeIndex: number | null): ReorderDrop | null {
  const zone = zoneAt(zones, y);
  if (zone === null) return null;
  const el = zones.get(zone) as HTMLElement;
  let index = 0;
  for (const row of el.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`)) {
    if (Number(row.getAttribute(ITEM_ATTR)) === activeIndex) continue;
    const rect = row.getBoundingClientRect();
    if (y > rect.top + rect.height / 2) index += 1;
  }
  return { zone, index };
}

export type ZoneProps = { "data-reorder-zone": string; ref: (el: HTMLElement | null) => void };
