import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import { pickEntryExtras, type JournalEntryExtras } from "../journal/choices.js";
import type { JournalKind, JournalScale, JournalStatus, JournalUrgency } from "../journal/fields.js";
import { humaniseDivisionId, placeRows } from "./divisions.js";
import type { ArcWaitingEntry } from "./journal-reads.js";
import { divisionRowOf } from "./tree.js";

/**
 * What waits in an arc, as `arc.waiting` answers it: every task in the tree
 * whose latest entry is `waiting` or `blocked`. What cannot be decided goes up
 * the tree as a `waiting` entry (`arc-common`, "goes up as a blurb"), and the
 * journal records no addressee, so everything waiting in the arc is listed,
 * and the operator, at the top, sees what has not been answered on the way.
 * Pure: the reads are the caller's.
 */

/** What waits; the entry's headline and answer choices are absent when it has none. */
export type ArcWaitingItem = JournalEntryExtras & {
  /** The entry's id: the latest entry of its task. */
  id: number;
  taskId: string | null;
  /** The session that wrote it, and the name it goes by. */
  sessionKey: string;
  label: string | null;
  divisionId: string | null;
  divisionName: string | null;
  status: JournalStatus;
  kind: JournalKind;
  scale: JournalScale;
  urgency: JournalUrgency;
  note: string;
  /** When its latest entry was written (ms). */
  since: number;
};

export function buildWaitingItems(params: {
  rows: readonly SessionTeamRow[];
  entries: readonly ArcWaitingEntry[];
}): ArcWaitingItem[] {
  const byKey = new Map(params.rows.map((row) => [row.key, row]));
  const placed = placeRows(params.rows.map(divisionRowOf));
  return params.entries.map((entry) => {
    const row = byKey.get(entry.sessionKey);
    const divisionId = placed.get(entry.sessionKey) ?? null;
    return {
      id: entry.id,
      taskId: entry.taskId,
      sessionKey: entry.sessionKey,
      label: row?.label ?? row?.displayName ?? null,
      divisionId,
      divisionName: divisionId ? humaniseDivisionId(divisionId) : null,
      status: entry.status,
      kind: entry.kind,
      scale: entry.scale,
      urgency: entry.urgency,
      note: entry.note,
      since: entry.at,
      ...pickEntryExtras(entry),
    };
  });
}
