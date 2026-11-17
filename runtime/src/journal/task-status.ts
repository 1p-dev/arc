import type { DatabaseSync } from "node:sqlite";
import { JOURNAL_SCALES, JOURNAL_URGENCIES, type JournalReadFilters, type JournalStatus } from "./fields.js";

/**
 * A task's current status is its latest entry's: a later entry with the same
 * task id, in the same project, supersedes the earlier one's status (protocol
 * test 3, 2026-11-16: an entry written `waiting` stayed `waiting` for good,
 * and the entry that closed it only said so in words). Entries stay as they
 * were written; nothing is edited. A read shows the current status on an
 * entry a later one has superseded, and a read by status keeps only each
 * task's latest entry (`read-page.ts`).
 *
 * "Later" is the order of writing (the entry id), not the clock: a clock that
 * steps back between two writes must not reopen a closed task. Any writer's
 * entry counts, so a manager's entry closes a worker's task as the worker's
 * own would. The project bounds the match because task ids are free text an
 * agent chooses, and two projects may reuse one; it is the project and not
 * the tree, since a tree's root changes when a level is added above it (the
 * reason the journal reads by project). The short random ids the arc skills
 * mint keep two trees in one project apart.
 *
 * The latest is taken at the read's own resolution: among the task's entries
 * of the kind it asks for and at or above its minimum scale and urgency, and
 * as of its `until`. So a summary from milestones up still shows a task's
 * latest milestone when steps of the same task came after it, and a read of
 * the past shows where each task stood then.
 */

export type JournalTaskLatest = { id: number; status: JournalStatus };

/**
 * The latest entry of a task, for a read with `filters`: one probe of the
 * task index per task the read meets, remembered for that read, sorting only
 * that task's own entries.
 */
export function createTaskLatestReader(
  db: DatabaseSync,
  filters: Pick<JournalReadFilters, "kind" | "minScale" | "minUrgency" | "untilMs">,
): (taskId: string, project: string | null) => JournalTaskLatest | null {
  const where = ["task_id = ?", "project IS ?"];
  const params: Array<string | number> = [];
  if (filters.kind !== null) {
    where.push("kind = ?");
    params.push(filters.kind);
  }
  if (filters.minScale !== null) {
    const scales = JOURNAL_SCALES.slice(JOURNAL_SCALES.indexOf(filters.minScale));
    where.push(`scale IN (${scales.map(() => "?").join(", ")})`);
    params.push(...scales);
  }
  if (filters.minUrgency !== null) {
    const urgencies = JOURNAL_URGENCIES.slice(JOURNAL_URGENCIES.indexOf(filters.minUrgency));
    where.push(`urgency IN (${urgencies.map(() => "?").join(", ")})`);
    params.push(...urgencies);
  }
  if (filters.untilMs !== null) {
    where.push("at <= ?");
    params.push(filters.untilMs);
  }
  const latest = db.prepare(
    `SELECT id, status FROM journal_entries INDEXED BY idx_journal_entries_task
      WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 1`,
  );
  const known = new Map<string, JournalTaskLatest | null>();
  return (taskId, project) => {
    const key = JSON.stringify([taskId, project]);
    if (!known.has(key)) {
      const row = latest.get(taskId, project, ...params) as { id: number; status: string } | undefined;
      // The table's CHECK holds the status to the six.
      known.set(key, row ? { id: row.id, status: row.status as JournalStatus } : null);
    }
    return known.get(key) ?? null;
  };
}
