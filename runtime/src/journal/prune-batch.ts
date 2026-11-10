import type { DatabaseSync } from "node:sqlite";
import type { JournalCursor } from "./fields.js";

/**
 * One batch of the journal prune, as SQL: the oldest entries beyond the cap
 * (older than `boundary`, the oldest of the newest JOURNAL_MAX_ENTRIES), except
 * each session's newest entry, which stays until the last-word horizon. An arc can be stopped and woken months later
 * (private-repo/1p/plans/arc/PLAN.md, "Recovery"), and the journal then
 * still says how far each position had got; past a year that last word goes
 * too, so one row per session cannot pile up for ever.
 *
 * The walk is the time index, oldest first, from `after` (where the previous
 * batch of the same run stopped), so the entries kept as last words are
 * walked once a run rather than once a batch. Whether an entry is its
 * session's newest is one probe of the session index. Selected and deleted in
 * one `BEGIN IMMEDIATE`, taken first, as the write slot requires.
 */

export type JournalPruneBatchParams = {
  /** The oldest entry within the cap: entries older than it go, unless they are their session's newest. */
  boundary: JournalCursor;
  /** Entries older than this go whatever they are. */
  lastWordBeforeMs: number;
  /** Where the previous batch of this run stopped; null for the first. */
  after: JournalCursor | null;
  batch: number;
};

export type JournalPruneBatchResult = { deleted: number; last: JournalCursor | null };

export const JOURNAL_PRUNE_SELECT_SQL = `
  SELECT e.id, e.at FROM journal_entries e INDEXED BY idx_journal_entries_at
   WHERE (e.at, e.id) < (?, ?)
     AND (e.at, e.id) > (?, ?)
     AND (e.at < ? OR EXISTS (
           SELECT 1 FROM journal_entries n INDEXED BY idx_journal_entries_session
            WHERE n.session_key = e.session_key AND (n.at, n.id) > (e.at, e.id)))
   ORDER BY e.at, e.id
   LIMIT ?`;

export function deleteJournalBatch(db: DatabaseSync, params: JournalPruneBatchParams): JournalPruneBatchResult {
  db.exec("BEGIN IMMEDIATE");
  try {
    const doomed = db
      .prepare(JOURNAL_PRUNE_SELECT_SQL)
      .all(
        params.boundary.at,
        params.boundary.id,
        params.after?.at ?? Number.MIN_SAFE_INTEGER,
        params.after?.id ?? Number.MIN_SAFE_INTEGER,
        params.lastWordBeforeMs,
        params.batch,
      ) as Array<{ id: number; at: number }>;
    if (doomed.length > 0) {
      db.prepare("DELETE FROM journal_entries WHERE id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(doomed.map((row) => row.id)),
      );
    }
    db.exec("COMMIT");
    const tail = doomed.at(-1);
    return { deleted: doomed.length, last: tail ? { at: tail.at, id: tail.id } : null };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
