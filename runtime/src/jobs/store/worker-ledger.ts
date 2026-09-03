/**
 * The job_worker_runs table: the durable record of every worker session a job
 * ever spawned.
 *
 * It is what stands between a coordinator and the session it was already
 * using. Two rules in here are load bearing. The default listing hides every
 * ENDED row -- terminal or `stale_unknown` -- and derives that list from
 * TERMINAL_WORKER_STATUSES rather than restating it, because a hand-written
 * copy silently omitted `retired` the moment that status was added and would
 * have shown a superseded worker as live. And nothing here revives a worker
 * that genuinely finished or genuinely broke: a job cancellation benched its
 * crew and may take them back, an explicit retry may restore a failed session,
 * and everything else stays as it ended.
 */

import { randomUUID } from "node:crypto";
import { getOrchestrationDb, sqlParams } from "../../easy-db/orchestration-store.js";
import { emitJobUpdated } from "../../infra/domain-events/publishers.js";
import type { WorkerRun, WorkerRunStatus } from "../../orchestration/types.js";

const TERMINAL_WORKER_STATUSES = new Set<WorkerRunStatus>([
  "done",
  "failed",
  "cancelled",
  "retired",
]);

function rowToWorkerRun(row: Record<string, unknown>): WorkerRun {
  return {
    id: row.id as string,
    jobId: row.jobId as string,
    runId: row.runId as string,
    taskId: row.taskId as string,
    agentId: row.agentId as string,
    workerSessionKey: row.workerSessionKey as string,
    subagentRunId: (row.subagentRunId as string) || undefined,
    parentSessionKey: (row.parentSessionKey as string) || undefined,
    coordinatorSessionKey: (row.coordinatorSessionKey as string) || undefined,
    spawnedAt: row.spawnedAt as string,
    linkedAt: (row.linkedAt as string) || undefined,
    lastSeenAt: (row.lastSeenAt as string) || undefined,
    endedAt: (row.endedAt as string) || undefined,
    status: row.status as WorkerRunStatus,
    spawnIdempotencyKey: (row.spawnIdempotencyKey as string) || undefined,
    error: (row.error as string) || undefined,
  };
}

export type ListWorkerRunsParams = {
  jobId?: string;
  runId?: string;
  taskId?: string;
  parentSessionKey?: string;
  workerSessionKey?: string;
  status?: WorkerRunStatus | WorkerRunStatus[];
  includeTerminal?: boolean;
  limit?: number;
};

export function isWorkerTerminal(status: WorkerRunStatus): boolean {
  return TERMINAL_WORKER_STATUSES.has(status);
}

export function listWorkerRuns(params: ListWorkerRunsParams = {}): WorkerRun[] {
  const db = getOrchestrationDb();
  const where: string[] = [];
  const bindings: unknown[] = [];

  if (params.jobId) {
    where.push("jobId = ?");
    bindings.push(params.jobId);
  }
  if (params.runId) {
    where.push("runId = ?");
    bindings.push(params.runId);
  }
  if (params.taskId) {
    where.push("taskId = ?");
    bindings.push(params.taskId);
  }
  if (params.parentSessionKey) {
    where.push("parentSessionKey = ?");
    bindings.push(params.parentSessionKey);
  }
  if (params.workerSessionKey) {
    where.push("workerSessionKey = ?");
    bindings.push(params.workerSessionKey);
  }
  if (params.status) {
    const statuses = Array.isArray(params.status) ? params.status : [params.status];
    where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    bindings.push(...statuses);
  } else if (params.includeTerminal !== true) {
    // Derived from TERMINAL_WORKER_STATUSES, not spelled out again: a
    // hand-written copy of this list silently omitted `retired` the moment that
    // status was added, which would have shown a superseded worker as live to
    // every default caller -- worse than the bug it was added to fix.
    // stale_unknown joins them here without being "terminal": it means "the run
    // ENDED, outcome unknown" (subagent_ended with outcome ok, or the startup
    // reaper), so it must not surface as a phantom worker either (#112).
    const ended: WorkerRunStatus[] = [...TERMINAL_WORKER_STATUSES, "stale_unknown"];
    where.push(`status NOT IN (${ended.map(() => "?").join(", ")})`);
    bindings.push(...ended);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(500, params.limit ?? 100));
  const rows = db
    .prepare(
      `SELECT * FROM job_worker_runs ${whereSql} ORDER BY COALESCE(lastSeenAt, linkedAt, spawnedAt) DESC LIMIT ?`,
    )
    .all(...sqlParams(...bindings, limit)) as Record<string, unknown>[];
  return rows.map(rowToWorkerRun);
}

export function getWorkerRunBySession(workerSessionKey: string): WorkerRun | null {
  return listWorkerRuns({ workerSessionKey, includeTerminal: true, limit: 1 })[0] ?? null;
}

export function recordWorkerSpawn(input: {
  jobId: string;
  runId: string;
  taskId: string;
  agentId: string;
  workerSessionKey: string;
  parentSessionKey?: string;
  coordinatorSessionKey?: string;
  spawnIdempotencyKey?: string;
}): WorkerRun {
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO job_worker_runs (
       id, jobId, runId, taskId, agentId, workerSessionKey, parentSessionKey,
       coordinatorSessionKey, spawnedAt, lastSeenAt, status, spawnIdempotencyKey
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'spawning', ?)
     ON CONFLICT(workerSessionKey) DO UPDATE SET
       jobId = excluded.jobId,
       runId = excluded.runId,
       taskId = excluded.taskId,
       agentId = excluded.agentId,
       parentSessionKey = excluded.parentSessionKey,
       coordinatorSessionKey = excluded.coordinatorSessionKey,
       lastSeenAt = excluded.lastSeenAt,
       status = 'spawning',
       spawnIdempotencyKey = excluded.spawnIdempotencyKey,
       error = NULL`,
  ).run(
    ...sqlParams(
      id,
      input.jobId,
      input.runId,
      input.taskId,
      input.agentId,
      input.workerSessionKey,
      input.parentSessionKey,
      input.coordinatorSessionKey,
      now,
      now,
      input.spawnIdempotencyKey ?? null,
    ),
  );
  emitJobUpdated(input.jobId, { field: "workers", action: "spawn_recorded" });
  return getWorkerRunBySession(input.workerSessionKey)!;
}

export function recordWorkerSpawnResult(
  workerSessionKey: string,
  subagentRunId: string,
): WorkerRun | null {
  return updateWorkerRun(workerSessionKey, {
    subagentRunId,
    status: "running",
    lastSeenAt: new Date().toISOString(),
  });
}

export function markWorkerLinked(input: {
  jobId: string;
  taskId: string;
  workerSessionKey: string;
  agentId?: string;
}): WorkerRun | null {
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE job_worker_runs
        SET linkedAt = COALESCE(linkedAt, ?),
            lastSeenAt = ?,
            status = CASE WHEN status = 'spawning' THEN 'running' ELSE status END,
            agentId = COALESCE(?, agentId)
      WHERE jobId = ? AND taskId = ? AND workerSessionKey = ?`,
  ).run(
    ...sqlParams(
      now,
      now,
      input.agentId ?? null,
      input.jobId,
      input.taskId,
      input.workerSessionKey,
    ),
  );
  emitJobUpdated(input.jobId, { field: "workers", action: "linked" });
  return getWorkerRunBySession(input.workerSessionKey);
}

export function touchWorkerSession(
  workerSessionKey: string | undefined,
  status?: WorkerRunStatus,
): WorkerRun | null {
  if (!workerSessionKey) {
    return null;
  }
  return updateWorkerRun(workerSessionKey, {
    ...(status ? { status } : {}),
    lastSeenAt: new Date().toISOString(),
  });
}

/**
 * Restore an ended worker ledger row when the same session is genuinely back
 * on its still-active claim. A normal automatic continuation may emit
 * `subagent_ended` before the next turn starts, so chat activity alone is not
 * enough to keep this durable ledger current.
 *
 * `allowFailed` is reserved for an explicit task retry followed by a fresh
 * self-claim. Ordinary run starts may only restore `stale_unknown`; they must
 * never revive a worker that deliberately failed or was cancelled.
 */
export function resumeWorkerSessionForActiveClaim(input: {
  workerSessionKey?: string;
  allowFailed?: boolean;
}): WorkerRun | null {
  if (!input.workerSessionKey) {
    return null;
  }
  const existing = getWorkerRunBySession(input.workerSessionKey);
  if (!existing) {
    return null;
  }
  const resumable =
    existing.status === "stale_unknown" ||
    (input.allowFailed === true && existing.status === "failed");
  if (!resumable) {
    return existing;
  }

  const lane = getOrchestrationDb()
    .prepare(
      `SELECT j.status AS jobStatus,
            r.status AS runStatus,
            t.status AS taskStatus,
            t.assignedTo AS assignedTo,
            t.sessionKey AS taskSessionKey
       FROM jobs j
       JOIN runs r ON r.jobId = j.id AND r.id = ?
       JOIN tasks t ON t.jobId = j.id AND t.runId = r.id AND t.id = ?
      WHERE j.id = ?`,
    )
    .get(...sqlParams(existing.runId, existing.taskId, existing.jobId)) as
    | {
        jobStatus: string;
        runStatus: string;
        taskStatus: string;
        assignedTo?: string;
        taskSessionKey?: string;
      }
    | undefined;
  if (
    !lane ||
    lane.jobStatus !== "active" ||
    lane.runStatus !== "active" ||
    lane.taskStatus !== "claimed" ||
    lane.assignedTo !== existing.agentId ||
    (Boolean(lane.taskSessionKey) && lane.taskSessionKey !== input.workerSessionKey)
  ) {
    return existing;
  }

  const now = new Date().toISOString();
  const result = getOrchestrationDb()
    .prepare(
      `UPDATE job_worker_runs
        SET status = 'running',
            endedAt = NULL,
            error = NULL,
            lastSeenAt = ?
      WHERE workerSessionKey = ?
        AND status IN (${input.allowFailed === true ? "'stale_unknown', 'failed'" : "'stale_unknown'"})`,
    )
    .run(...sqlParams(now, input.workerSessionKey));
  const updated = getWorkerRunBySession(input.workerSessionKey);
  if (Number(result.changes) === 1 && updated) {
    emitJobUpdated(updated.jobId, { field: "workers", action: "resumed" });
  }
  return updated;
}

export function markWorkerTerminal(input: {
  workerSessionKey?: string;
  status: Extract<WorkerRunStatus, "done" | "failed" | "cancelled" | "retired" | "stale_unknown">;
  error?: string;
  endedAt?: string;
}): WorkerRun | null {
  if (!input.workerSessionKey) {
    return null;
  }
  return updateWorkerRun(input.workerSessionKey, {
    status: input.status,
    endedAt: input.endedAt ?? new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    error: input.error,
  });
}

/**
 * How a `subagent_ended` outcome maps to a ledger status. Exported so the one
 * consumer that has to make this judgement WITHOUT a usable ledger row -- the
 * claim release, when the row belongs to an earlier task -- reads the verdict
 * from here rather than keeping a copy that can drift.
 */
export function workerStatusFromHookOutcome(outcome: string | undefined): WorkerRunStatus {
  if (outcome === "ok") {
    return "stale_unknown";
  }
  if (outcome === "killed" || outcome === "reset" || outcome === "deleted") {
    return "cancelled";
  }
  return "failed";
}

export function markWorkerEndedFromHook(event: {
  targetSessionKey?: string;
  runId?: string;
  outcome?: string;
  error?: string;
  endedAt?: number;
  reason?: string;
}): WorkerRun | null {
  const sessionKey = event.targetSessionKey;
  if (!sessionKey) {
    return null;
  }
  const existing = getWorkerRunBySession(sessionKey);
  if (!existing) {
    return null;
  }
  if (isWorkerTerminal(existing.status)) {
    return existing;
  }
  const status = workerStatusFromHookOutcome(event.outcome);
  return updateWorkerRun(sessionKey, {
    status,
    subagentRunId: event.runId ?? existing.subagentRunId,
    endedAt: event.endedAt ? new Date(event.endedAt).toISOString() : new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    error: event.error ?? event.reason,
  });
}

export function workerCancellationRequested(workerSessionKey: string | undefined): boolean {
  if (!workerSessionKey) {
    return false;
  }
  return getWorkerRunBySession(workerSessionKey)?.status === "cancelled";
}

/**
 * Un-terminalise the workers a job cancellation benched, so a resumed job gets
 * its crew back instead of a board of tombstones.
 *
 * Cancelling a job marks every live worker `cancelled` and sends it a
 * cooperative stop. None of that destroys anything: the worker's session, its
 * transcript and its workspace all survive, so the row is the only thing
 * standing between the coordinator and the session it was already using. The
 * recovery ladder prefers steering an existing worker session over spawning a
 * replacement, and that preference is worthless if the ledger says the session
 * is dead.
 *
 * Returns to `running` rather than `spawning`: the session exists and has run,
 * so `spawning` would describe a birth that already happened. `endedAt` and
 * `error` are cleared through explicit NULLs because `updateWorkerRun` skips
 * undefined fields and could never unset them.
 *
 * Only `cancelled` rows are touched. `done`, `failed` and `stale_unknown` are
 * outcomes the cancellation did not cause, and reviving those would restart
 * work that genuinely finished or genuinely broke.
 */
export function reviveCancelledWorkerRuns(params: { jobId: string; runId?: string }): {
  revived: number;
  workerSessionKeys: string[];
} {
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  const where = params.runId
    ? "jobId = ? AND runId = ? AND status = 'cancelled'"
    : "jobId = ? AND status = 'cancelled'";
  const bindings = params.runId ? [params.jobId, params.runId] : [params.jobId];
  const rows = db
    .prepare(`SELECT workerSessionKey FROM job_worker_runs WHERE ${where}`)
    .all(...sqlParams(...bindings)) as Array<Record<string, unknown>>;
  const workerSessionKeys = rows.map((row) => row.workerSessionKey as string);
  if (workerSessionKeys.length === 0) {
    return { revived: 0, workerSessionKeys: [] };
  }
  const result = db
    .prepare(
      `UPDATE job_worker_runs
        SET status = 'running',
            endedAt = NULL,
            error = NULL,
            lastSeenAt = ?
      WHERE ${where}`,
    )
    .run(...sqlParams(now, ...bindings));
  emitJobUpdated(params.jobId, { field: "workers", action: "updated" });
  return { revived: Number(result.changes ?? 0), workerSessionKeys };
}

export function pruneOldTerminalWorkerRuns(retentionDays = 30): {
  deleted: number;
  cutoff: string;
} {
  const safeDays = Math.max(1, Math.floor(retentionDays));
  const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
  const db = getOrchestrationDb();
  const result = db
    .prepare(
      `DELETE FROM job_worker_runs
      WHERE status IN ('done', 'failed', 'cancelled', 'retired', 'stale_unknown')
        AND COALESCE(endedAt, lastSeenAt, spawnedAt) < ?`,
    )
    .run(...sqlParams(cutoff));
  return { deleted: Number(result.changes ?? 0), cutoff };
}

/**
 * Terminalise phantom-active rows left behind by a dead runtime process (#112).
 * Workers are in-process subagent runs, so after a restart every row still in
 * `spawning`/`running` is a carcass -- there is no process that could bump it
 * again -- yet the durable ledger carried them as active indefinitely (the
 * subagent_ended hook never fired for a killed process). Marks them
 * `stale_unknown` (ended, outcome unknown) with an explanatory error.
 *
 * `minAgeMs` is a safety margin so a row written moments before the call (or
 * by a racing same-boot spawn) is never touched; rows younger than it are
 * picked up by the next restart's sweep instead.
 */
export function reapStaleWorkerRuns(minAgeMs = 10 * 60 * 1000): { reaped: number; cutoff: string } {
  const cutoff = new Date(Date.now() - Math.max(0, minAgeMs)).toISOString();
  const now = new Date().toISOString();
  const db = getOrchestrationDb();
  const result = db
    .prepare(
      `UPDATE job_worker_runs
        SET status = 'stale_unknown',
            endedAt = COALESCE(endedAt, ?),
            error = COALESCE(error, 'reaped at gateway startup: the process that ran this worker is gone')
      WHERE status IN ('spawning', 'running')
        AND COALESCE(lastSeenAt, linkedAt, spawnedAt) < ?`,
    )
    .run(...sqlParams(now, cutoff));
  return { reaped: Number(result.changes ?? 0), cutoff };
}

function updateWorkerRun(
  workerSessionKey: string,
  fields: Partial<Omit<WorkerRun, "id" | "workerSessionKey">>,
): WorkerRun | null {
  const db = getOrchestrationDb();
  const sets: string[] = [];
  const bindings: unknown[] = [];
  const allowed: Array<keyof typeof fields> = [
    "jobId",
    "runId",
    "taskId",
    "agentId",
    "subagentRunId",
    "parentSessionKey",
    "coordinatorSessionKey",
    "linkedAt",
    "lastSeenAt",
    "endedAt",
    "status",
    "spawnIdempotencyKey",
    "error",
  ];
  for (const key of allowed) {
    if (fields[key] === undefined) {
      continue;
    }
    sets.push(`${key} = ?`);
    bindings.push(fields[key]);
  }
  if (sets.length === 0) {
    return getWorkerRunBySession(workerSessionKey);
  }
  db.prepare(`UPDATE job_worker_runs SET ${sets.join(", ")} WHERE workerSessionKey = ?`).run(
    ...sqlParams(...bindings, workerSessionKey),
  );
  const updated = getWorkerRunBySession(workerSessionKey);
  if (updated) {
    emitJobUpdated(updated.jobId, { field: "workers", action: "updated" });
  }
  return updated;
}
