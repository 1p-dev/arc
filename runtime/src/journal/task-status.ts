import type { DatabaseSync } from "node:sqlite";
import type { JournalStatus } from "./fields.js";

/**
 * A task's current status is its latest entry's: a later entry with the same
 * task id, in the same project, supersedes the earlier one's status (protocol
 * test 3, 2026-11-16: an entry written `waiting` stayed `waiting` for good,
 * and the entry that closed it only said so in words). Entries stay as they
 * were written; nothing is edited. A read shows the current status on an
 * entry a later one has superseded, and a read by status keeps only each
 * task's latest entry (`store.ts`).
 *
 * Any writer's entry counts, so a manager's entry closes a worker's task as
 * the worker's own would. The project bounds the match because task ids are
 * free text an agent chooses, and two projects may reuse one.
 */

export type JournalTaskLatest = { id: number; status: JournalStatus };

/**
 * The latest entry of a task, one indexed probe per task, remembered for the
 * read that made the reader: a page names at most a few tasks many times.
 */
export function createTaskLatestReader(
  db: DatabaseSync,
): (taskId: string, project: string | null) => JournalTaskLatest | null {
  const latest = db.prepare(
    `SELECT id, status FROM journal_entries INDEXED BY idx_journal_entries_task
      WHERE task_id = ? AND project IS ? ORDER BY at DESC, id DESC LIMIT 1`,
  );
  const known = new Map<string, JournalTaskLatest | null>();
  return (taskId, project) => {
    const key = JSON.stringify([taskId, project]);
    if (!known.has(key)) {
      const row = latest.get(taskId, project) as { id: number; status: string } | undefined;
      // The table's CHECK holds the status to the six.
      known.set(key, row ? { id: row.id, status: row.status as JournalStatus } : null);
    }
    return known.get(key) ?? null;
  };
}
