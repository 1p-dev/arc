/**
 * The task_sessions table: the append-only record of every session that ever
 * touched a task.
 *
 * One row per (task, session, role), so a coordinator claim, a worker link and
 * a worker complete leave three. It backs the Team tab, the silent-exit
 * reminder and logs_query's back-trace, and it is the reason a resumed session
 * can still be traced to the work it did.
 */

import { randomUUID } from "node:crypto";
import { getOrchestrationDb, sqlParams } from "../../easy-db/orchestration-store.js";
import type { Task } from "../../orchestration/types.js";
import { getJob } from "./jobs.js";
import { rowToTask } from "./rows.js";
import { listRuns } from "./runs.js";
import { listTasks } from "./tasks.js";

// ---------------------------------------------------------------------------
// Task session history (queryable session timeline per task)
// ---------------------------------------------------------------------------

export type TaskSessionRole =
  | "spawn"
  | "claim"
  | "link"
  | "complete"
  | "fail"
  | "drop"
  | "retry"
  | "plan_submit"
  | "plan_approve"
  | "plan_reject";

export interface TaskSessionRow {
  id: string;
  jobId: string;
  taskId: string;
  sessionKey: string;
  agentId?: string;
  role: TaskSessionRole;
  recordedAt: string;
  message?: string;
}

/**
 * Append a row to `task_sessions`, the per-task session timeline. Append-only.
 * One row per (task, session, role) -- coordinator claim + worker link +
 * worker complete produces three rows. Used by UI session-timeline views and
 * logs_query for back-tracing every session that ever touched a task.
 *
 * `sessionKey` is required; pass null/undefined inputs as no-ops (we don't
 * want partial rows). agentId is parsed from the sessionKey if not supplied.
 */
export function recordTaskSession(input: {
  jobId: string;
  taskId: string;
  sessionKey: string | null | undefined;
  role: TaskSessionRole;
  agentId?: string | null;
  message?: string;
}): void {
  if (!input.sessionKey) {
    return;
  }
  const db = getOrchestrationDb();
  const id = randomUUID();
  const recordedAt = new Date().toISOString();
  // Derive agentId from key if not provided. sessionKey shape:
  //   "agent:<agentId>:..." | "agent:<agentId>" | bare "<agentId>"
  let agentId = input.agentId ?? undefined;
  if (!agentId) {
    const m = input.sessionKey.match(/^agent:([^:]+)/);
    if (m) {
      agentId = m[1];
    } else if (!input.sessionKey.includes(":")) {
      agentId = input.sessionKey;
    }
  }
  // node:sqlite rejects `undefined` (only string/number/null/bigint/Buffer
  // are bindable) -- it throws "Provided value cannot be bound to SQLite
  // parameter N". Coerce optional fields to `null` so the INSERT survives
  // when callers omit them. Hit by task_claim / task_complete / task_link
  // (none of which pass `message`), which broke every claim until this fix.
  db.prepare(
    `INSERT INTO task_sessions (id, jobId, taskId, sessionKey, agentId, role, recordedAt, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...sqlParams(
      id,
      input.jobId,
      input.taskId,
      input.sessionKey,
      agentId ?? null,
      input.role,
      recordedAt,
      input.message ?? null,
    ),
  );
}

/**
 * Find tasks still claimed by a specific worker session. Used by the
 * silent-exit reminder: when a subagent run-ends and its session still has
 * a claimed task with no terminal verb called, that's a silent exit and
 * the worker needs a nudge. Reads from the `tasks.sessionKey` column
 * directly (single SELECT, no JOIN through `task_sessions`).
 */
export function findClaimedTasksForSession(sessionKey: string): Task[] {
  if (!sessionKey) {
    return [];
  }
  const db = getOrchestrationDb();
  const rows = db
    .prepare(`SELECT * FROM tasks WHERE sessionKey = ? AND status = 'claimed'`)
    .all(...sqlParams(sessionKey)) as Record<string, unknown>[];
  return rows.map(rowToTask);
}

/** Read the full session timeline for a task, oldest first. */
export function listTaskSessions(taskId: string): TaskSessionRow[] {
  const db = getOrchestrationDb();
  const rows = db
    .prepare(
      `SELECT id, jobId, taskId, sessionKey, agentId, role, recordedAt, message
       FROM task_sessions WHERE taskId = ? ORDER BY recordedAt ASC`,
    )
    .all(...sqlParams(taskId)) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: r.id as string,
    jobId: r.jobId as string,
    taskId: r.taskId as string,
    sessionKey: r.sessionKey as string,
    agentId: (r.agentId as string) || undefined,
    role: r.role as TaskSessionRole,
    recordedAt: r.recordedAt as string,
    message: (r.message as string) || undefined,
  }));
}

export interface JobSessionRow {
  /** Canonical session identifier (route to chat history, send target). */
  sessionKey: string;
  /** Agent id, for avatar + display name lookups in the UI. */
  agentId: string;
  /** Distinguishes the coordinator pin from worker rows. */
  kind: "coordinator" | "worker";
  /** Task this session worked on. Undefined for coordinator. */
  taskId?: string;
  taskTitle?: string;
  taskStatus?: Task["status"];
  /**
   * Latest recordedAt across all task_sessions rows for this sessionKey,
   * used for sorting and the "recently active" tint. ISO 8601.
   */
  lastActiveAt?: string;
}

/**
 * List sessions for a single run within a job: the run's coordinator plus
 * every worker session that claimed / linked / completed one of the run's
 * tasks. Backs the Team tab. The shape is intentionally flat for UI
 * consumption -- one row per (sessionKey, taskId) pair so the same agent
 * appearing on two tasks shows up twice with each task title.
 *
 * Per-run because a job can have multiple runs (retries, resumed runs,
 * manual re-runs); lumping every run's sessions into one sidebar mixes
 * unrelated conversations. Run scoping comes from `tasks.runId` (worker
 * rows) and `runs.coordinatorSessionKey` (coordinator pin).
 */
export async function listJobSessions(jobId: string, runId: string): Promise<JobSessionRow[]> {
  const db = getOrchestrationDb();
  const tasks = (await listTasks(jobId)).filter((t) => t.runId === runId);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  if (tasks.length === 0 && !runId) {
    return [];
  }

  // Worker rows. Join through tasks to filter by runId; task_sessions
  // itself doesn't carry runId so we do the filter in TS after grouping.
  const taskIds = new Set(tasks.map((t) => t.id));
  const sessionRows =
    taskIds.size === 0
      ? []
      : (db
          .prepare(
            `SELECT sessionKey, agentId, taskId, MAX(recordedAt) AS lastActiveAt
           FROM task_sessions
          WHERE jobId = ?
          GROUP BY sessionKey, taskId`,
          )
          .all(...sqlParams(jobId)) as Array<Record<string, unknown>>);

  const out: JobSessionRow[] = [];

  // Coordinator pin = THIS run's coordinator session, not the job's
  // most-recent. The runs table carries one coordinatorSessionKey per run.
  const runs = await listRuns(jobId);
  const run = runs.find((r) => r.id === runId);
  const job = await getJob(jobId);
  if (job && run?.coordinatorSessionKey) {
    out.push({
      sessionKey: run.coordinatorSessionKey,
      agentId: job.team.coordinator.agentId,
      kind: "coordinator",
      lastActiveAt: run.createdAt ?? job.updatedAt ?? job.createdAt,
    });
  }

  for (const r of sessionRows) {
    const taskId = (r.taskId as string) || undefined;
    if (!taskId || !taskIds.has(taskId)) {
      continue;
    }
    const sessionKey = r.sessionKey as string;
    const agentId = (r.agentId as string) || "unknown";
    const lastActiveAt = (r.lastActiveAt as string) || undefined;
    if (out.some((existing) => existing.sessionKey === sessionKey && existing.taskId === taskId)) {
      continue;
    }
    if (
      out.some((existing) => existing.sessionKey === sessionKey && existing.kind === "coordinator")
    ) {
      continue;
    }
    const task = taskById.get(taskId);
    out.push({
      sessionKey,
      agentId,
      kind: "worker",
      taskId,
      taskTitle: task?.title,
      taskStatus: task?.status,
      lastActiveAt,
    });
  }

  return out;
}
