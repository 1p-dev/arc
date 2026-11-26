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
 *
 * But an end ends the task at every resolution: a later entry at task scale or
 * above that completed, stopped or failed it is the task's current status in
 * a read that leaves that entry out, while the row shown stays the read's own
 * (A-1126-18, 26 Nov 2026: a task with a milestone "active" and then a
 * task-scale "completed" still read as active in a milestone summary, and a
 * read by status "active" at that scale still listed it). A step's end is
 * progress, not the task's: "Part 1 drafted" completes a step of a milestone
 * that goes on.
 */

/** The statuses that end a task. */
const ENDS: ReadonlySet<string> = new Set(["completed", "stopped", "failed"]);
/** The scales whose end is the task's own: a step's end is progress within it. */
const ENDING_SCALES = JOURNAL_SCALES.slice(JOURNAL_SCALES.indexOf("task"));

/** A task's latest entry at a read's resolution (`id`), and the task's status now (`status`): that entry's, or a later end's. */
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
  // A read that leaves some of a task's entries out asks too for the task's latest end among them.
  const narrowed = filters.kind !== null || filters.minScale !== null || filters.minUrgency !== null;
  const untilParams = filters.untilMs !== null ? [filters.untilMs] : [];
  const lastEnd = narrowed
    ? db.prepare(
        `SELECT id, status FROM journal_entries INDEXED BY idx_journal_entries_task
          WHERE task_id = ? AND project IS ?${filters.untilMs !== null ? " AND at <= ?" : ""}
            AND scale IN (${ENDING_SCALES.map(() => "?").join(", ")})
          ORDER BY id DESC LIMIT 1`,
      )
    : null;
  const known = new Map<string, JournalTaskLatest | null>();
  return (taskId, project) => {
    const key = JSON.stringify([taskId, project]);
    if (!known.has(key)) {
      const row = latest.get(taskId, project, ...params) as { id: number; status: string } | undefined;
      if (!row) {
        known.set(key, null);
      } else {
        const end = lastEnd?.get(taskId, project, ...untilParams, ...ENDING_SCALES) as
          | { id: number; status: string }
          | undefined;
        // The table's CHECK holds the status to the six. A later end the read left out is the task's status now.
        const status = end && end.id > row.id && ENDS.has(end.status) ? end.status : row.status;
        known.set(key, { id: row.id, status: status as JournalStatus });
      }
    }
    return known.get(key) ?? null;
  };
}
