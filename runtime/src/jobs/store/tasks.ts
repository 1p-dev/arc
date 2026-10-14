/**
 * The tasks table: reads, the bulk write, and the atomic single-row mutations.
 *
 * `saveTasks` rewrites the WHOLE task array (DELETE all + re-INSERT), so two
 * callers doing `listTasks -> mutate one -> saveTasks` reinsert each other's
 * stale snapshot and silently revert a sibling's change. That lost-update
 * flipped claimed tasks back to `pending` mid-flight on job 005b8509. The
 * primitives below touch ONE row with a single statement; saveTasks remains
 * only for genuine bulk writes (job creation, run start).
 */

import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { emitTasksUpdated } from "../../infra/domain-events/publishers.js";
import type { Task } from "../../orchestration/types.js";
import { rowToTask, sql } from "./rows.js";

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export async function listTasks(jobId: string, _base?: string): Promise<Task[]> {
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT * FROM tasks WHERE jobId = ? ORDER BY createdAt ASC").all(jobId) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToTask);
}

export interface ListTasksByAgentParams {
  agentId: string;
  offset?: number;
  limit?: number;
}

export interface ListTasksByAgentResult {
  tasks: Task[];
  total: number;
  offset: number;
  limit: number;
}

export async function listTasksByAgent(params: ListTasksByAgentParams): Promise<ListTasksByAgentResult> {
  const db = getOrchestrationDb();
  const { agentId, offset = 0, limit = 20 } = params;

  const countRow = db.prepare("SELECT COUNT(*) as cnt FROM tasks WHERE assignedTo = ?").get(agentId) as Record<
    string,
    unknown
  >;
  const total = (countRow.cnt as number) ?? 0;

  const rows = db
    .prepare("SELECT * FROM tasks WHERE assignedTo = ? ORDER BY createdAt DESC LIMIT ? OFFSET ?")
    .all(agentId, limit, offset) as Record<string, unknown>[];

  return { tasks: rows.map(rowToTask), total, offset, limit };
}

export async function getTask(taskId: string, jobId: string, _base?: string): Promise<Task | null> {
  const db = getOrchestrationDb();
  const row = db.prepare("SELECT * FROM tasks WHERE id = ? AND jobId = ?").get(taskId, jobId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToTask(row) : null;
}

/**
 * Valid task status values. Used by `coerceTaskStatus` to keep invalid
 * statuses out of the DB. Mirrors the union in types.ts but at runtime so
 * we can validate string inputs from any caller (tools, restore paths,
 * external imports, LLM-driven calls that bypassed task_complete, ...).
 */
const VALID_TASK_STATUSES = new Set([
  "pending",
  "approved",
  "claimed",
  "planning",
  "done",
  "failed",
  "dropped",
  "cancelled",
]);

/**
 * Coerce an incoming task status to a valid value. Logs and returns the
 * fallback when the input doesn't match. The most common mistake is
 * "completed" -- LLMs frequently use that word and at least one code path
 * has been observed writing it into the DB (job 2bcf587a, 2026-05-17),
 * which then breaks downstream coordinator logic that checks for "done".
 * Map it to "done" so the task continues to flow.
 *
 * Anything else unknown becomes "pending" so the orchestrator can re-pick
 * it up; we don't silently drop the row.
 */
function coerceTaskStatus(status: string, taskId: string): Task["status"] {
  if (VALID_TASK_STATUSES.has(status)) {
    return status as Task["status"];
  }
  if (status === "completed") {
    console.warn(
      `[team-orchestration] task ${taskId} arrived with status="completed"; coercing to "done". Find and fix the writer.`,
    );
    return "done";
  }
  console.error(`[team-orchestration] task ${taskId} arrived with invalid status="${status}"; coercing to "pending".`);
  return "pending";
}

/** The `assignment` column: the note as JSON, or NULL when there is none. */
function serialiseAssignment(note: Task["assignment"]): string | null {
  return note && Object.keys(note).length > 0 ? JSON.stringify(note) : null;
}

export async function saveTasks(jobId: string, tasks: Task[], _base?: string): Promise<void> {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    // Remove all tasks for this job, then re-insert
    db.prepare("DELETE FROM tasks WHERE jobId = ?").run(jobId);

    const stmt = db.prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, dependsOn, createdBy, createdAt, claimedAt, completedAt, result, plan, planApprovedBy, sessionKey, workspaceIndexes, artifacts, recoveryAttempts, assignment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const t of tasks) {
      const safeStatus = coerceTaskStatus(t.status, t.id);
      if (safeStatus !== t.status) {
        t.status = safeStatus;
      }
      stmt.run(
        sql(t.id),
        sql(t.jobId || jobId),
        sql(t.runId),
        sql(t.title),
        sql(t.description),
        sql(safeStatus),
        sql(t.assignedTo),
        JSON.stringify(t.dependsOn ?? []),
        sql(t.createdBy),
        sql(t.createdAt),
        sql(t.claimedAt),
        sql(t.completedAt),
        sql(t.result),
        sql(t.plan),
        sql(t.planApprovedBy),
        sql(t.sessionKey),
        JSON.stringify(t.workspaceIndexes ?? []),
        JSON.stringify(t.artifacts ?? []),
        t.recoveryAttempts ?? 0,
        serialiseAssignment(t.assignment),
      );
    }

    db.exec("COMMIT");
    emitTasksUpdated(jobId);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Atomic single-task mutations
//
// `saveTasks` rewrites the WHOLE task array (DELETE all + re-INSERT). When two
// callers each do the read-modify-write cycle `listTasks -> mutate one ->
// saveTasks`, the second writer's stale snapshot reinserts the OTHER task's old
// row -- silently reverting the first writer's change. This lost-update is what
// flipped claimed tasks back to `pending` mid-flight on job 005b8509 (4 workers
// claiming + linking within seconds). It is the same class as the loadedTools
// clobber: a full-snapshot read-modify-write with no per-row scope.
//
// These primitives touch ONE row with a single atomic statement, so concurrent
// mutations of sibling tasks (or the same task's different fields) cannot clobber
// each other. Every single-task mutator should use these instead of saveTasks;
// saveTasks remains only for genuine bulk/setup writes (job creation, run start).
// ---------------------------------------------------------------------------

/** Columns that {@link updateTaskFields} is allowed to patch, with the
 * serializer each needs. Mirrors the INSERT in `saveTasks`. JSON columns are
 * stringified; scalars go through `sql()` (undefined -> NULL); `status` is
 * coerced to a valid value by the caller. */
const TASK_PATCH_COLUMNS = new Set<keyof Task>([
  "runId",
  "title",
  "description",
  "status",
  "assignedTo",
  "dependsOn",
  "claimedAt",
  "completedAt",
  "result",
  "plan",
  "planApprovedBy",
  "sessionKey",
  "workspaceIndexes",
  "artifacts",
  "recoveryAttempts",
  "assignment",
]);
const TASK_JSON_COLUMNS = new Set<keyof Task>(["dependsOn", "workspaceIndexes", "artifacts"]);

/**
 * Atomically patch a single task's fields with one `UPDATE ... WHERE id` -- no
 * read-modify-write of the whole array, so it cannot clobber a concurrent
 * mutation of a sibling task. Pass a field explicitly as `undefined` to set the
 * column to NULL (e.g. clearing `assignedTo` on rollback). Returns the freshly
 * read row, or null if the task does not exist. Unknown keys are ignored.
 */
export async function updateTaskFields(jobId: string, taskId: string, patch: Partial<Task>): Promise<Task | null> {
  const db = getOrchestrationDb();
  const assignments: string[] = [];
  const values: import("node:sqlite").SQLInputValue[] = [];
  for (const key of Object.keys(patch) as (keyof Task)[]) {
    if (!TASK_PATCH_COLUMNS.has(key)) {
      continue;
    }
    let raw = patch[key];
    if (key === "status" && typeof raw === "string") {
      raw = coerceTaskStatus(raw, taskId);
    }
    assignments.push(`${key} = ?`);
    if (TASK_JSON_COLUMNS.has(key)) {
      values.push(JSON.stringify(raw ?? []));
    } else if (key === "recoveryAttempts") {
      values.push(typeof raw === "number" ? raw : 0);
    } else if (key === "assignment") {
      values.push(serialiseAssignment(raw as Task["assignment"]));
    } else {
      values.push(sql(raw));
    }
  }
  if (assignments.length === 0) {
    return getTask(taskId, jobId);
  }
  values.push(taskId, jobId);
  const info = db.prepare(`UPDATE tasks SET ${assignments.join(", ")} WHERE id = ? AND jobId = ?`).run(...values);
  if (Number(info.changes) > 0) {
    emitTasksUpdated(jobId);
  }
  return getTask(taskId, jobId);
}

/**
 * Atomically flip a task from `pending`/`approved` to `claimed` only if it is
 * still in that status. The `WHERE ... status IN (...)` clause makes the claim
 * race-free: exactly one concurrent caller's UPDATE affects a row, so the winner
 * is whoever's `info.changes === 1`. Returns true if THIS call won the claim,
 * false if the task was already moved (or does not exist). Eliminates both the
 * spawn-then-check duplicate-claim race AND the lost-update revert.
 */
export async function claimTaskConditional(
  jobId: string,
  taskId: string,
  fields: { assignedTo: string; sessionKey?: string; claimedAt: string; assignment?: Task["assignment"] },
): Promise<boolean> {
  const db = getOrchestrationDb();
  // `assignment` is written on every claim, NULL when this one needs no note,
  // so a re-claim never inherits the reason an earlier assignee was given.
  const info = db
    .prepare(
      `UPDATE tasks SET status = 'claimed', assignedTo = ?, sessionKey = ?, claimedAt = ?, assignment = ?
     WHERE id = ? AND jobId = ? AND status IN ('pending', 'approved')`,
    )
    .run(
      sql(fields.assignedTo),
      sql(fields.sessionKey),
      sql(fields.claimedAt),
      serialiseAssignment(fields.assignment),
      taskId,
      jobId,
    );
  const won = Number(info.changes) > 0;
  if (won) {
    emitTasksUpdated(jobId);
  }
  return won;
}

/**
 * Insert a single new task row. Used by `task_add` instead of pushing onto the
 * array and rewriting the whole set -- a `task_add` racing a concurrent claim
 * must not DELETE+reinsert (and thereby revert) the claimed sibling. Mirrors the
 * column list + serialization in `saveTasks`.
 */
export async function insertTask(jobId: string, task: Task): Promise<void> {
  const db = getOrchestrationDb();
  const safeStatus = coerceTaskStatus(task.status, task.id);
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, dependsOn, createdBy, createdAt, claimedAt, completedAt, result, plan, planApprovedBy, sessionKey, workspaceIndexes, artifacts, recoveryAttempts, assignment)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(task.id),
    sql(task.jobId || jobId),
    sql(task.runId),
    sql(task.title),
    sql(task.description),
    sql(safeStatus),
    sql(task.assignedTo),
    JSON.stringify(task.dependsOn ?? []),
    sql(task.createdBy),
    sql(task.createdAt),
    sql(task.claimedAt),
    sql(task.completedAt),
    sql(task.result),
    sql(task.plan),
    sql(task.planApprovedBy),
    sql(task.sessionKey),
    JSON.stringify(task.workspaceIndexes ?? []),
    JSON.stringify(task.artifacts ?? []),
    task.recoveryAttempts ?? 0,
    serialiseAssignment(task.assignment),
  );
  emitTasksUpdated(jobId);
}
