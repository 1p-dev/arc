/**
 * The runs table: a job's ordered attempts at its objective.
 *
 * Runs are ordered by an explicit `order` column rather than by time, because
 * a retried or manually re-run job's rows do not arrive in the order they are
 * meant to be read in.
 */

import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { emitJobUpdated, emitRunsUpdated } from "../../infra/domain-events/publishers.js";
import type { Run } from "../../orchestration/types.js";
import { rowToRun, sql } from "./rows.js";

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export async function listRuns(jobId: string, _base?: string): Promise<Run[]> {
  const db = getOrchestrationDb();
  const rows = db
    .prepare('SELECT * FROM runs WHERE jobId = ? ORDER BY "order" ASC, createdAt ASC')
    .all(jobId) as Record<string, unknown>[];
  return rows.map(rowToRun);
}

export async function saveRuns(jobId: string, runs: Run[], _base?: string): Promise<void> {
  const db = getOrchestrationDb();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM runs WHERE jobId = ?").run(jobId);

    const stmt = db.prepare(
      `INSERT INTO runs (id, jobId, instruction, createdAt, status, tasks, dependsOn, plan, summary, "order", coordinatorSessionKey)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const r of runs) {
      stmt.run(
        sql(r.id),
        sql(r.jobId || jobId),
        sql(r.instruction),
        sql(r.createdAt),
        sql(r.status),
        JSON.stringify(r.tasks ?? []),
        JSON.stringify(r.dependsOn ?? []),
        sql(r.plan),
        sql(r.summary),
        r.order ?? 0,
        sql(r.coordinatorSessionKey),
      );
    }

    db.exec("COMMIT");
    emitRunsUpdated(jobId);
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Atomically insert a single run without touching existing rows.
 * Safe under concurrency -- no read-modify-write cycle.
 */
export async function insertRun(run: Run): Promise<void> {
  const db = getOrchestrationDb();
  db.prepare(
    `INSERT INTO runs (id, jobId, instruction, createdAt, status, tasks, dependsOn, plan, summary, "order", coordinatorSessionKey)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(run.id),
    sql(run.jobId),
    sql(run.instruction),
    sql(run.createdAt),
    sql(run.status),
    JSON.stringify(run.tasks ?? []),
    JSON.stringify(run.dependsOn ?? []),
    sql(run.plan),
    sql(run.summary),
    run.order ?? 0,
    sql(run.coordinatorSessionKey),
  );
  emitRunsUpdated(run.jobId);
}

/**
 * Atomically update specific fields on a single run.
 * Only the provided fields are overwritten.
 */
export async function updateRun(
  runId: string,
  fields: Partial<Pick<Run, "status" | "summary" | "coordinatorSessionKey" | "plan" | "tasks">>,
): Promise<void> {
  const db = getOrchestrationDb();
  const sets: string[] = [];
  const values: import("node:sqlite").SQLInputValue[] = [];

  if (fields.status !== undefined) {
    sets.push("status = ?");
    values.push(sql(fields.status));
  }
  if (fields.summary !== undefined) {
    sets.push("summary = ?");
    values.push(sql(fields.summary));
  }
  if (fields.coordinatorSessionKey !== undefined) {
    sets.push("coordinatorSessionKey = ?");
    values.push(sql(fields.coordinatorSessionKey));
  }
  if (fields.plan !== undefined) {
    sets.push("plan = ?");
    values.push(sql(fields.plan));
  }
  if (fields.tasks !== undefined) {
    sets.push("tasks = ?");
    values.push(JSON.stringify(fields.tasks));
  }

  if (sets.length === 0) {
    return;
  }
  values.push(runId);
  db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);

  // Emit for the job that owns this run
  const row = db.prepare("SELECT jobId FROM runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
  if (row) {
    emitRunsUpdated(row.jobId as string);
  }
}

/**
 * Atomically append a run ID to the job's runs JSON array (if not already present).
 * Safe under concurrency -- single UPDATE, no read-modify-write.
 */
export async function appendJobRunId(jobId: string, runId: string): Promise<void> {
  const db = getOrchestrationDb();
  // json_each check prevents duplicate entries
  const row = db
    .prepare("SELECT 1 FROM jobs, json_each(jobs.runs) WHERE jobs.id = ? AND json_each.value = ?")
    .get(jobId, runId) as Record<string, unknown> | undefined;

  if (!row) {
    db.prepare(`UPDATE jobs SET runs = json_insert(runs, '$[#]', ?), updatedAt = ? WHERE id = ?`).run(
      runId,
      new Date().toISOString(),
      jobId,
    );
    emitJobUpdated(jobId);
  }
}
