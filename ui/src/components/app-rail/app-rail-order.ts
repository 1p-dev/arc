import { appRailEntryKey, type AppRailEntry, type AppRailEntryId, type AppRailGroups } from "./app-rail-types";

/** One line of the saved order, as `apps.rail.get` answers it. An empty list is the built-in order. */
export interface SavedRailEntry extends AppRailEntryId {
  hidden?: boolean;
}

/** One change to the saved order, as `apps.rail.update` takes it. Without `before` the place is the end of the group. */
export interface AppRailChange {
  op: "add" | "remove" | "move";
  entry: AppRailEntryId;
  before?: AppRailEntryId;
}

const FIXED_BUILTINS: ReadonlySet<string> = new Set(["trash"]);
/** The built-in entries that can be taken off. The others stay, so nobody can lock themselves out. */
const REMOVABLE_BUILTINS: ReadonlySet<string> = new Set(["dashboard", "search", "all"]);

const sameEntry = (a: AppRailEntryId, b: AppRailEntryId) => a.kind === b.kind && a.ref === b.ref;
const idOf = ({ kind, ref }: AppRailEntryId): AppRailEntryId => ({ kind, ref });

/** Whether an entry has a saved place. The project the person is in has none while it is not pinned (`passing`). */
export function canMoveEntry(entry: AppRailEntry): boolean {
  return !entry.passing && !(entry.kind === "builtin" && FIXED_BUILTINS.has(entry.ref));
}

export function canRemoveEntry(entry: AppRailEntry): boolean {
  return !entry.passing && (entry.kind !== "builtin" || REMOVABLE_BUILTINS.has(entry.ref));
}

function onRibbon(entry: AppRailEntry, savedLine: { place: number; hidden: boolean } | undefined): boolean {
  if (entry.passing) return true;
  // A new ribbon starts with only Chats, Inbox, Dashboard, Manage and All; Search, projects, pages, chats and agents
  // appear only when the saved ribbon names them.
  if (entry.kind !== "builtin" || entry.ref === "search") return savedLine !== undefined && !savedLine.hidden;
  return !(savedLine?.hidden && canRemoveEntry(entry));
}

function orderGroup(entries: readonly AppRailEntry[], saved: readonly SavedRailEntry[]): AppRailEntry[] {
  const places = new Map(saved.map((line, place) => [appRailEntryKey(line), { place, hidden: line.hidden === true }]));
  const shown = entries.filter((entry) => onRibbon(entry, places.get(appRailEntryKey(entry))));
  const dashboardPlace = places.get("builtin:dashboard")?.place;
  const placeOf = (entry: AppRailEntry) => {
    const place = places.get(appRailEntryKey(entry))?.place;
    if (place !== undefined) return place;
    // Older saved orders never named Manage (it lived at the bottom). Place it directly after Dashboard when
    // Dashboard was saved, matching the runtime's `fullRail`.
    if (entry.kind === "builtin" && entry.ref === "manage" && dashboardPlace !== undefined) return dashboardPlace + 0.5;
    return Number.POSITIVE_INFINITY;
  };
  const placed = shown.filter((entry) => !entry.passing);
  // Entries the saved order does not name stand at the end, in the built-in order among themselves.
  const ordered = [
    ...placed.filter((entry) => placeOf(entry) !== Number.POSITIVE_INFINITY).sort((a, b) => placeOf(a) - placeOf(b)),
    ...placed.filter((entry) => placeOf(entry) === Number.POSITIVE_INFINITY),
  ];
  const passing = shown.filter((entry) => entry.passing);
  const afterAll = ordered.findIndex((entry) => entry.kind === "builtin" && entry.ref === "all") + 1;
  return [...ordered.slice(0, afterAll), ...passing, ...ordered.slice(afterAll)];
}

/**
 * The saved ribbon laid over the built-in entries. An empty saved list draws only the essential entries (Chats, Inbox,
 * Dashboard, Manage and All, plus a passing project); Search, projects, pages, chats and agents show only when named in
 * `saved`, and the foot is fixed.
 */
export function orderAppRail(groups: AppRailGroups, saved: readonly SavedRailEntry[]): AppRailGroups {
  return { top: orderGroup(groups.top, saved), middle: orderGroup(groups.middle, saved), bottom: groups.bottom };
}

/**
 * The change that puts an entry at `index` among the entries of its group that can be moved, counted without the entry
 * itself. Null when it may not move or would stand where it does.
 */
export function moveChange(group: readonly AppRailEntry[], entry: AppRailEntryId, index: number): AppRailChange | null {
  const movable = group.filter(canMoveEntry);
  const from = movable.findIndex((candidate) => sameEntry(candidate, entry));
  if (from < 0) return null;
  const others = movable.filter((_, place) => place !== from);
  const to = Math.max(0, Math.min(index, others.length));
  if (to === from) return null;
  const before = others[to];
  return { op: "move", entry: idOf(entry), ...(before ? { before: idOf(before) } : {}) };
}

/** The change for "Move up" (-1) or "Move down" (1), null at that end of the group. */
export function stepChange(group: readonly AppRailEntry[], entry: AppRailEntryId, step: -1 | 1): AppRailChange | null {
  const from = group.filter(canMoveEntry).findIndex((candidate) => sameEntry(candidate, entry));
  return from < 0 || from + step < 0 ? null : moveChange(group, entry, from + step);
}

/**
 * The rail as it will stand after a move, for drawing it while the change is being saved. Drawing the saved order again
 * undoes it, which is what a refused change needs.
 */
export function withMove(groups: AppRailGroups, change: AppRailChange): AppRailGroups {
  if (change.op !== "move") return groups;
  const move = (group: AppRailEntry[]): AppRailEntry[] => {
    const moved = group.find((entry) => sameEntry(entry, change.entry));
    if (!moved) return group;
    const { before } = change;
    const order = group.filter((entry) => entry !== moved && !entry.passing);
    const at = before ? order.findIndex((entry) => sameEntry(entry, before)) : -1;
    order.splice(at < 0 ? order.length : at, 0, moved);
    return orderGroup(group, order);
  };
  return { top: move(groups.top), middle: move(groups.middle), bottom: groups.bottom };
}
