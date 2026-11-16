/**
 * The moves of the routing list (components/routing-list): within a place, and
 * from one place to the other. Pure, so the list's drag, its quiet menu and its
 * keyboard all go through the same function and the order they write is the
 * same whichever way the operator moved a row.
 *
 * The list is drawn from ONE array of rows, each carrying `place`, so a row is
 * in exactly one place by construction; `normaliseRows` repairs a set that a
 * page handed with a row twice.
 */

export type RoutableListId = "routable" | "notRoutable";

export interface PlacedRow {
  /** Unique across the set. */
  id: string;
  place: RoutableListId;
}

/** The rows of one place, in order. */
export function rowsIn<T extends PlacedRow>(rows: readonly T[], place: RoutableListId): T[] {
  return rows.filter((row) => row.place === place);
}

/**
 * Make a set of rows safe to draw and to save: a row with an id already seen
 * is dropped, and when the two copies disagree about the place the row lands
 * in "notRoutable", the place that cannot bill by itself. The result lists the
 * routable rows first, then the others, each place in the order it had.
 */
export function normaliseRows<T extends PlacedRow>(rows: readonly T[]): T[] {
  const lowest = new Map<string, RoutableListId>();
  for (const row of rows) {
    if (row.place === "notRoutable") lowest.set(row.id, "notRoutable");
    else if (!lowest.has(row.id)) lowest.set(row.id, "routable");
  }
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    kept.push(row.place === lowest.get(row.id) ? row : { ...row, place: lowest.get(row.id) as RoutableListId });
  }
  return [...rowsIn(kept, "routable"), ...rowsIn(kept, "notRoutable")];
}

/**
 * Move the row `id` to `to`: its place, and its index within that place counted
 * after the row has left it (an index past the end appends). A move is a move:
 * the row is in the place it was sent to and nowhere else. Returns the same
 * array for an unknown id or a move that changes nothing.
 */
export function moveRoutingRow<T extends PlacedRow>(
  rows: readonly T[],
  id: string,
  to: { place: RoutableListId; index: number },
): readonly T[] {
  const clean = normaliseRows(rows);
  const from = clean.find((row) => row.id === id);
  if (!from) return rows;
  const inPlace = rowsIn(clean, from.place);
  const fromIndex = inPlace.indexOf(from);
  const rest = clean.filter((row) => row !== from);
  const target = rowsIn(rest, to.place);
  const at = Math.min(Math.max(to.index, 0), target.length);
  if (from.place === to.place && at === fromIndex) return rows;
  target.splice(at, 0, from.place === to.place ? from : { ...from, place: to.place });
  const other: RoutableListId = to.place === "routable" ? "notRoutable" : "routable";
  const next = to.place === "routable" ? [...target, ...rowsIn(rest, other)] : [...rowsIn(rest, other), ...target];
  return next;
}
