/**
 * The moves of the two-list component (RoutableLists): within a list, and
 * from one list to the other. Pure, so the component's drag, its arrows and
 * its keyboard all go through the same function and the order they write is
 * the same whichever way the operator moved a row.
 */

export type RoutableListId = "routable" | "notRoutable";

export interface RoutablePlace {
  list: RoutableListId;
  index: number;
}

export interface RoutableListsValue<T> {
  routable: T[];
  notRoutable: T[];
}

/**
 * Take the row at `from` out and put it at `to`. `to.index` is where the row
 * ends up in the list it lands in, counted after the row has left (so a move
 * inside one list is the plain remove-then-insert a drag has always done, and
 * dropping on a row in the other list puts the moved row in front of it). An
 * index past the end appends. Returns the same object for a move that changes
 * nothing, or whose source place holds no row.
 */
export function moveRoutableItem<T>(
  value: RoutableListsValue<T>,
  from: RoutablePlace,
  to: RoutablePlace,
): RoutableListsValue<T> {
  const source = value[from.list];
  if (from.index < 0 || from.index >= source.length) return value;
  if (from.list === to.list && from.index === Math.min(Math.max(to.index, 0), source.length - 1)) return value;

  const next: RoutableListsValue<T> = { routable: value.routable.slice(), notRoutable: value.notRoutable.slice() };
  const [moved] = next[from.list].splice(from.index, 1);
  const target = next[to.list];
  target.splice(Math.min(Math.max(to.index, 0), target.length), 0, moved);
  return next;
}

// ---------------------------------------------------------------------------
// One set of rows, each with its place (the routing list, components/routing-list).
//
// The two-list value above holds a row in either array, so nothing stops a
// page handing the same row to both. The routing list is drawn from ONE array
// of rows, each carrying `place`, so a row is in exactly one place by
// construction. Pages that still hold two lists go through `rowsFromLists`
// on the way in and `listsFromRows` on the way out, which also repairs any
// row found in both.
// ---------------------------------------------------------------------------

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

/** Two lists as one set of rows. An id in both lists is one row, in "notRoutable". */
export function rowsFromLists<T extends { id: string }>(routable: readonly T[], notRoutable: readonly T[]): Array<T & PlacedRow> {
  return normaliseRows([
    ...routable.map((row) => ({ ...row, place: "routable" as const })),
    ...notRoutable.map((row) => ({ ...row, place: "notRoutable" as const })),
  ]);
}

/** One set of rows as the two lists a page writes. The two never share a row. */
export function listsFromRows<T extends PlacedRow>(rows: readonly T[]): RoutableListsValue<T> {
  const clean = normaliseRows(rows);
  return { routable: rowsIn(clean, "routable"), notRoutable: rowsIn(clean, "notRoutable") };
}
