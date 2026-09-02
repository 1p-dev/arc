/**
 * The activities table: the per-task event log the job UI renders as a
 * timeline. Append-only.
 */

import { randomUUID } from "node:crypto";
import { getOrchestrationDb } from "../../easy-db/orchestration-store.js";
import { emitActivityUpdated } from "../../infra/domain-events/publishers.js";
import type { TaskActivity, TaskActivityKind } from "../../orchestration/types.js";
import { rowToActivity, sql } from "./rows.js";

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

export async function listActivities(jobId: string, _base?: string): Promise<TaskActivity[]> {
  const db = getOrchestrationDb();
  const rows = db
    .prepare("SELECT * FROM activities WHERE jobId = ? ORDER BY timestamp ASC")
    .all(jobId) as Record<string, unknown>[];
  return rows.map(rowToActivity);
}

export async function appendActivity(
  jobId: string,
  activity: TaskActivity,
  _base?: string,
): Promise<void> {
  const db = getOrchestrationDb();
  db.prepare(
    `INSERT INTO activities (id, jobId, taskId, kind, agent, message, timestamp, sessionKey)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(activity.id),
    sql(activity.jobId || jobId),
    sql(activity.taskId),
    sql(activity.kind),
    sql(activity.agent),
    sql(activity.message),
    sql(activity.timestamp),
    sql(activity.sessionKey),
  );
  emitActivityUpdated(jobId, activity.taskId, {
    kind: activity.kind,
    sessionKey: activity.sessionKey,
  });
}

export function buildActivity(
  jobId: string,
  taskId: string,
  kind: TaskActivityKind,
  agent: string,
  message?: string,
  sessionKey?: string,
): TaskActivity {
  return {
    id: randomUUID(),
    jobId,
    taskId,
    kind,
    agent,
    message,
    timestamp: new Date().toISOString(),
    sessionKey,
  };
}
