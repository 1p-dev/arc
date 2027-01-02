import { appRailEntryKey, type AppRailEntry, type AppRailEntryId, type AppRailGroups, type AppRailZone } from "./app-rail-types";

/** One line of the saved order, as `apps.rail.get` answers it. An empty list is the built-in order. */
export interface SavedRailEntry extends AppRailEntryId {
  zone?: AppRailZone;
  hidden?: boolean;
}

/**
 * One change to the saved order, as `apps.rail.update` takes it.
 * With `before`, the entry moves into `before`'s zone (`builtin/settings` is the last place of the bottom zone).
 * Without `before`, the place is the end of the top zone or the first place of the bottom zone.
 */
export interface AppRailChange {
  op: "add" | "remove" | "move";
  entry: AppRailEntryId;
  zone?: AppRailZone;
  before?: AppRailEntryId;
}

/** The runtime's anchor for the last movable slot of the bottom zone (directly above Settings). */
export const SETTINGS_ENTRY_ID: AppRailEntryId = { kind: "builtin", ref: "settings" };

const FIXED_BUILTINS: ReadonlySet<string> = new Set(["project", "settings", "trash", "account"]);
/** The built-in entries that can be taken off. The others stay, so nobody can lock themselves out. */
const REMOVABLE_BUILTINS: ReadonlySet<string> = new Set(["dashboard"]);
/** Built-ins from older ribbons that no longer belong on the rail. */
const RETIRED_BUILTINS: ReadonlySet<string> = new Set(["all", "manage", "search"]);

const sameEntry = (a: AppRailEntryId, b: AppRailEntryId) => a.kind === b.kind && a.ref === b.ref;
const idOf = ({ kind, ref }: AppRailEntryId): AppRailEntryId => ({ kind, ref });

export function isIgnoredBuiltIn(ref: string): boolean {
  return FIXED_BUILTINS.has(ref) || RETIRED_BUILTINS.has(ref);
}

/** Default zone when a saved line has none (older runtime) or is newly added without a zone. */
export function defaultZoneFor(entry: AppRailEntryId): AppRailZone {
  return entry.kind === "builtin" && entry.ref === "dashboard" ? "bottom" : "top";
}

/** Whether an entry has a saved place and may be moved between and within the two zones. */
export function canMoveEntry(entry: AppRailEntry): boolean {
  return !(entry.kind === "builtin" && FIXED_BUILTINS.has(entry.ref));
}

export function canRemoveEntry(entry: AppRailEntry): boolean {
  return entry.kind !== "builtin" || REMOVABLE_BUILTINS.has(entry.ref);
}

function onRibbon(entry: AppRailEntry, savedLine: { place: number; hidden: boolean } | undefined): boolean {
  // A new ribbon starts with top Chats, Inbox and bottom Dashboard; projects, pages, chats and agents appear only when
  // named in the saved ribbon.
  if (entry.kind !== "builtin") return savedLine !== undefined && !savedLine.hidden;
  if (RETIRED_BUILTINS.has(entry.ref)) return false;
  return !(savedLine?.hidden && canRemoveEntry(entry));
}

function sortZone(entries: readonly AppRailEntry[], places: ReadonlyMap<string, { place: number }>): AppRailEntry[] {
  const placed = entries.filter((entry) => places.has(appRailEntryKey(entry)));
  const unnamed = entries.filter((entry) => !places.has(appRailEntryKey(entry)));
  placed.sort((a, b) => places.get(appRailEntryKey(a))!.place - places.get(appRailEntryKey(b))!.place);
  return [...placed, ...unnamed];
}

/**
 * The saved ribbon laid over the built-in entries across the two zones. An empty saved list draws top Chats, Inbox and
 * bottom Dashboard (plus fixed Trash while non-empty); lines without a `zone` (older runtime) place Dashboard in the
 * bottom zone and everything else in the top zone, dropping retired All, Manage and Search.
 */
export function orderAppRail(groups: AppRailGroups, saved: readonly SavedRailEntry[]): AppRailGroups {
  const places = new Map(
    saved.map((line, place) => [
      appRailEntryKey(line),
      { place, zone: line.zone ?? defaultZoneFor(line), hidden: line.hidden === true },
    ]),
  );
  const fixedTop = groups.top.filter((entry) => !canMoveEntry(entry));
  const fixedBottom = groups.bottom.filter((entry) => !canMoveEntry(entry));
  const movable = [...groups.top.filter(canMoveEntry), ...groups.bottom.filter(canMoveEntry)];
  const shown = movable.filter((entry) => onRibbon(entry, places.get(appRailEntryKey(entry))));
  const zoneOf = (entry: AppRailEntry): AppRailZone => places.get(appRailEntryKey(entry))?.zone ?? defaultZoneFor(entry);
  return {
    top: [...fixedTop, ...sortZone(shown.filter((entry) => zoneOf(entry) === "top"), places)],
    bottom: [...sortZone(shown.filter((entry) => zoneOf(entry) === "bottom"), places), ...fixedBottom],
  };
}

/** Which zone a movable entry currently stands in, or null if it is fixed or absent. */
export function entryZone(groups: AppRailGroups, entry: AppRailEntryId): AppRailZone | null {
  if (groups.top.some((candidate) => canMoveEntry(candidate) && sameEntry(candidate, entry))) return "top";
  if (groups.bottom.some((candidate) => canMoveEntry(candidate) && sameEntry(candidate, entry))) return "bottom";
  return null;
}

/**
 * The change that puts an entry at `index` among the movable entries of `zone`, counted without the entry itself.
 * Null when it may not move or would stand where it already does.
 */
export function moveChange(
  groups: AppRailGroups,
  entry: AppRailEntryId,
  zone: AppRailZone,
  index: number,
): AppRailChange | null {
  const topMovable = groups.top.filter(canMoveEntry);
  const bottomMovable = groups.bottom.filter(canMoveEntry);
  const fromTop = topMovable.findIndex((candidate) => sameEntry(candidate, entry));
  const fromBottom = fromTop >= 0 ? -1 : bottomMovable.findIndex((candidate) => sameEntry(candidate, entry));
  if (fromTop < 0 && fromBottom < 0) return null;
  const fromZone: AppRailZone = fromTop >= 0 ? "top" : "bottom";
  const fromIndex = fromTop >= 0 ? fromTop : fromBottom;

  const targetList = zone === "top" ? topMovable : bottomMovable;
  const others = targetList.filter((candidate) => !sameEntry(candidate, entry));
  const to = Math.max(0, Math.min(index, others.length));
  if (zone === fromZone && to === fromIndex) return null;

  if (zone === "top") {
    const before = others[to];
    return { op: "move", entry: idOf(entry), zone: "top", ...(before ? { before: idOf(before) } : {}) };
  }
  if (to === 0) return { op: "move", entry: idOf(entry), zone: "bottom" };
  if (to < others.length) return { op: "move", entry: idOf(entry), zone: "bottom", before: idOf(others[to]) };
  return { op: "move", entry: idOf(entry), zone: "bottom", before: SETTINGS_ENTRY_ID };
}

/** The change for "Move up" (-1) or "Move down" (1) within the entry's current zone, null at that end. */
export function stepChange(groups: AppRailGroups, entry: AppRailEntryId, step: -1 | 1): AppRailChange | null {
  const zone = entryZone(groups, entry);
  if (!zone) return null;
  const movable = (zone === "top" ? groups.top : groups.bottom).filter(canMoveEntry);
  const from = movable.findIndex((candidate) => sameEntry(candidate, entry));
  const to = from + step;
  return from < 0 || to < 0 || to >= movable.length ? null : moveChange(groups, entry, zone, to);
}

/** The change for "Move to top" (end of top) or "Move to bottom" (first place of bottom), null if already there. */
export function zoneChange(groups: AppRailGroups, entry: AppRailEntryId, zone: AppRailZone): AppRailChange | null {
  if (entryZone(groups, entry) === zone) return null;
  const target = (zone === "top" ? groups.top : groups.bottom).filter(canMoveEntry);
  return moveChange(groups, entry, zone, zone === "top" ? target.length : 0);
}

/**
 * The rail as it will stand after a move, for drawing it while the change is being saved. Mirrors the runtime's
 * `applyRailChange` across both zones so drawing the saved order again undoes a refused change seamlessly.
 */
export function withMove(groups: AppRailGroups, change: AppRailChange): AppRailGroups {
  if (change.op !== "move") return groups;
  const topMovable = groups.top.filter(canMoveEntry);
  const bottomMovable = groups.bottom.filter(canMoveEntry);
  const fixedTop = groups.top.filter((entry) => !canMoveEntry(entry));
  const fixedBottom = groups.bottom.filter((entry) => !canMoveEntry(entry));
  const fromTop = topMovable.find((entry) => sameEntry(entry, change.entry));
  const fromBottom = fromTop ? undefined : bottomMovable.find((entry) => sameEntry(entry, change.entry));
  const moved = fromTop ?? fromBottom;
  if (!moved) return groups;

  const nextTop = topMovable.filter((entry) => entry !== moved);
  const nextBottom = bottomMovable.filter((entry) => entry !== moved);
  const { before, zone } = change;

  if (before && sameEntry(before, SETTINGS_ENTRY_ID)) {
    nextBottom.push(moved);
  } else if (before) {
    const topAt = nextTop.findIndex((entry) => sameEntry(entry, before));
    if (topAt >= 0) {
      nextTop.splice(topAt, 0, moved);
    } else {
      const bottomAt = nextBottom.findIndex((entry) => sameEntry(entry, before));
      if (bottomAt >= 0) nextBottom.splice(bottomAt, 0, moved);
      else if ((zone ?? (fromTop ? "top" : "bottom")) === "bottom") nextBottom.unshift(moved);
      else nextTop.push(moved);
    }
  } else {
    const targetZone: AppRailZone = zone ?? (fromTop ? "top" : "bottom");
    if (targetZone === "bottom") nextBottom.unshift(moved);
    else nextTop.push(moved);
  }

  return { top: [...fixedTop, ...nextTop], bottom: [...nextBottom, ...fixedBottom] };
}
