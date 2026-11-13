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
