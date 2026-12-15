import { isManagerRole } from "../sessions/session-role.js";

/**
 * An arc's divisions as a live page shows them, read from the tree's own rows
 * (`sessions/arc-team.ts` holds the rules; this only reads what they wrote).
 *
 * A division's id never changes: when a stored display name exists
 * (`sessions/arc-division-names.ts`), it is shown in place of the id-derived
 * name; otherwise the readable name is the id's prefix, humanised
 * (`arc-ui-abcdef012345` is "Arc UI").
 */

/** A random part of a division id: 6 or more hex digits, at least one a digit. */
const isRandomPart = (part: string) => /^[0-9a-f]{6,}$/i.test(part) && /\d/.test(part);

/**
 * A division id as words: its random parts dropped, each other part
 * capitalised, one of one or two letters in capitals ("ui", "qa"). The id
 * itself when nothing readable is left.
 */
export function humaniseDivisionId(id: string): string {
  const words = id
    .split(/[-_.]+/)
    .filter((part) => part && !isRandomPart(part))
    .map((part) =>
      part.length <= 2 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase(),
    );
  return words.length > 0 ? words.join(" ") : id;
}

/**
 * A division's display name: its stored name when set (`arc_divisions`), else
 * the id-derived `humaniseDivisionId(id)`.
 */
export function divisionDisplayName(id: string, storedNames?: ReadonlyMap<string, string>): string {
  const stored = storedNames?.get(id)?.trim();
  return stored || humaniseDivisionId(id);
}

/** The fields of a tree row the divisions are read from. */
export type DivisionRow = {
  key: string;
  parentKey: string | null;
  role: string | null;
  arcTeam: string | null;
  arcTeamsLed: string[];
  state: string | null;
};

/**
 * Each row's division: its own; else, as `readArcTeamPlace` reads it, the
 * division its nearest placed session above leads, else that session's own.
 * Rows come parent before child (the tree's depth order); a row whose parent
 * the answer does not hold is read on its own row only.
 */
export function placeRows(rows: readonly DivisionRow[]): Map<string, string | null> {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const placedAbove = new Map<string, DivisionRow | null>();
  const division = new Map<string, string | null>();
  for (const row of rows) {
    const parent = row.parentKey ? byKey.get(row.parentKey) : undefined;
    const above = parent
      ? parent.arcTeam || parent.arcTeamsLed.length > 0
        ? parent
        : (placedAbove.get(parent.key) ?? null)
      : null;
    placedAbove.set(row.key, above);
    division.set(row.key, row.arcTeam ?? above?.arcTeamsLed[0] ?? above?.arcTeam ?? null);
  }
  return division;
}

export type ArcDivisionView = {
  id: string;
  /** Stored display name when set, else derived from the id (`humaniseDivisionId`). */
  name: string;
  /** The session that leads it (`arcTeamsLed`), when the answer holds it. */
  leadKey: string | null;
  /** Its lead first, then its co-managers (`arcTeam` and the manager role). */
  managerKeys: string[];
  counts: { sessions: number; managers: number; workers: number; running: number };
};

/** Every division the rows name, in the order first met. */
export function summariseDivisions(
  rows: readonly DivisionRow[],
  placed: ReadonlyMap<string, string | null>,
  storedNames?: ReadonlyMap<string, string>,
): ArcDivisionView[] {
  const views = new Map<string, ArcDivisionView>();
  const viewOf = (id: string): ArcDivisionView => {
    let view = views.get(id);
    if (!view) {
      view = {
        id,
        name: divisionDisplayName(id, storedNames),
        leadKey: null,
        managerKeys: [],
        counts: { sessions: 0, managers: 0, workers: 0, running: 0 },
      };
      views.set(id, view);
    }
    return view;
  };
  for (const row of rows) {
    for (const id of row.arcTeamsLed) {
      const view = viewOf(id);
      view.leadKey ??= row.key;
      view.managerKeys = [row.key, ...view.managerKeys.filter((key) => key !== row.key)];
    }
    const id = placed.get(row.key);
    if (!id) {
      continue;
    }
    const view = viewOf(id);
    const manager = isManagerRole(row.role) || row.arcTeamsLed.includes(id);
    if (manager && !view.managerKeys.includes(row.key)) {
      view.managerKeys.push(row.key);
    }
    view.counts.sessions += 1;
    view.counts[manager ? "managers" : "workers"] += 1;
    if (row.state === "running") {
      view.counts.running += 1;
    }
  }
  return [...views.values()];
}
