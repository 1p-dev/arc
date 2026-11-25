/**
 * Which record folders are the asking arc's own, for `arc.records.list`'s order (A-1125-60). A record repo can hold
 * thousands of decisions across every division, and the page reads them a page at a time, newest first: without this
 * the asking arc's own decisions were the first cut (25 Nov 2026, mai: 48 of its 174 in the newest 1000).
 *
 * The asking chat's own division ranks first, then every division below it, then the rest. A chat in no division
 * (the main chat an arc started from) takes the arc's top divisions as its own. The repo's top `decisions/` folder,
 * whose records have no division, is the arc's own too. Pure: the team tree is read by the caller.
 */

import { type DivisionRow, placeRows } from "../divisions.js";

/** Ranks: the asking arc's own division, the divisions below it, every other. */
export const OWN = 0;
export const BELOW = 1;
export const OTHER = 2;

export type DivisionRank = (division: string) => number;

/** Every division the rows name, each with the division its lead is placed in (none at the top). */
function parentsOf(rows: readonly DivisionRow[], placed: ReadonlyMap<string, string | null>): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  for (const row of rows) {
    for (const led of row.arcTeamsLed) {
      const above = placed.get(row.key) ?? null;
      if (!parents.has(led)) {
        parents.set(led, above && above !== led ? above : null);
      }
    }
    const own = placed.get(row.key);
    if (own && !parents.has(own)) {
      parents.set(own, null);
    }
  }
  return parents;
}

/**
 * The rank of each division for `sessionKey`, from the team tree under its root (rows parent before child, as
 * `session_team.tree` answers them). A division the tree does not name ranks with the rest.
 */
export function divisionRanksFor(sessionKey: string, rows: readonly DivisionRow[]): DivisionRank {
  const placed = placeRows(rows);
  const parents = parentsOf(rows, placed);
  const asking = rows.find((row) => row.key === sessionKey);
  const own = new Set<string>(
    asking
      ? [...asking.arcTeamsLed, ...(placed.get(asking.key) ? [placed.get(asking.key) as string] : [])]
      : [],
  );
  if (own.size === 0) {
    for (const [division, parent] of parents) {
      if (parent === null) {
        own.add(division);
      }
    }
  }
  const below = new Set<string>();
  // Bounded by the number of divisions: each is added once, and a cycle in stored links adds nothing twice.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [division, parent] of parents) {
      if (parent !== null && !own.has(division) && !below.has(division) && (own.has(parent) || below.has(parent))) {
        below.add(division);
        grew = true;
      }
    }
  }
  return (division) => (division === "" || own.has(division) ? OWN : below.has(division) ? BELOW : OTHER);
}
