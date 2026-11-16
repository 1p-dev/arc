import type { DatabaseSync } from "node:sqlite";
import type { JournalCursor } from "./fields.js";

/**
 * One batch of the journal prune, as SQL: up to `batch` of the oldest entries
 * older than `boundary`, the oldest entry within the cap. Every entry past the
 * boundary goes, each session's last one included (Frank, 2026-11-10), so the
 * walk reads exactly the rows it deletes: one range of the time index, bounded
 * by the LIMIT in rows read as well as in rows deleted, with no probe per row.
 * Their file rows go with them (`ON DELETE CASCADE`).
 *
 * One autocommit statement: it reads before it takes the write lock, but a
 * busy failure has deleted nothing, so the write slot may retry it.
 */

export type JournalPruneBatchParams = {
  /** The oldest entry within the cap: entries older than it go. */
  boundary: JournalCursor;
  batch: number;
};

export type JournalPruneBatchResult = { deleted: number };

export const JOURNAL_PRUNE_DELETE_SQL = `
  DELETE FROM journal_entries WHERE id IN (
    SELECT id FROM journal_entries INDEXED BY idx_journal_entries_at
     WHERE (at, id) < (?, ?)
     ORDER BY at, id
     LIMIT ?)`;

export function deleteJournalBatch(db: DatabaseSync, params: JournalPruneBatchParams): JournalPruneBatchResult {
  const result = db
    .prepare(JOURNAL_PRUNE_DELETE_SQL)
    .run(params.boundary.at, params.boundary.id, Math.max(1, Math.floor(params.batch)));
  return { deleted: Number(result.changes ?? 0) };
}
