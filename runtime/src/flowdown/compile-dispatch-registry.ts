/**
 * The Flowdown compile lane claim: one row per (jobId, stage) in
 * `flow_compile_dispatches`, holding the task that owns the lane and the plan
 * hash that seals it.
 *
 * There is no module state here on purpose -- every mutator goes straight to
 * the orchestration database. That is what lets the plugin's build tools and
 * the runtime agree about who holds a lane without a singleton between them,
 * and it is why this module needed no two-graph proof when it moved.
 *
 * Placed in `flowdown/` ahead of chunk 17, which owns the rest of the domain
 * and may relocate this into the `store/` layer its plan describes. It moved
 * early only because the workspace file tools read it to decide whether
 * plan.md is locked.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import type { Job } from "../orchestration/types.js";

export type FlowdownCompileDispatchStage = "planner" | "compiler";

export type FlowdownCompileDispatch = {
  jobId: string;
  stage: FlowdownCompileDispatchStage;
  taskId: string;
  sourceHash: string;
  planHash: string | null;
  reservedAt: number;
};

export function getFlowdownCompileDispatch(
  jobId: string,
  stage: FlowdownCompileDispatchStage,
): FlowdownCompileDispatch | null {
  const row = getDb()
    .prepare(
      `SELECT jobId, stage, taskId, sourceHash, planHash, reservedAt
       FROM flow_compile_dispatches
      WHERE jobId = ? AND stage = ?`,
    )
    .get(...sqlParams(jobId, stage)) as FlowdownCompileDispatch | undefined;
  return row ?? null;
}

export function reserveFlowdownCompileDispatch(input: {
  jobId: string;
  stage: FlowdownCompileDispatchStage;
  taskId: string;
  sourceHash: string;
  planHash?: string;
}): { ok: true; dispatch: FlowdownCompileDispatch } | { ok: false; existing: FlowdownCompileDispatch } {
  const reservedAt = Date.now();
  const result = getDb()
    .prepare(
      `INSERT INTO flow_compile_dispatches (
       jobId, stage, taskId, sourceHash, planHash, reservedAt
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(jobId, stage) DO NOTHING`,
    )
    .run(...sqlParams(input.jobId, input.stage, input.taskId, input.sourceHash, input.planHash ?? null, reservedAt));
  if (Number(result.changes) === 1) {
    return {
      ok: true,
      dispatch: {
        jobId: input.jobId,
        stage: input.stage,
        taskId: input.taskId,
        sourceHash: input.sourceHash,
        planHash: input.planHash ?? null,
        reservedAt,
      },
    };
  }
  return {
    ok: false,
    existing: getFlowdownCompileDispatch(input.jobId, input.stage)!,
  };
}

export function releaseFlowdownCompileDispatch(
  jobId: string,
  stage: FlowdownCompileDispatchStage,
  taskId: string,
): void {
  getDb()
    .prepare("DELETE FROM flow_compile_dispatches WHERE jobId = ? AND stage = ? AND taskId = ?")
    .run(...sqlParams(jobId, stage, taskId));
}

/**
 * Start a verified correction attempt on the same job without inheriting its old
 * stages. Returns what was cleared, because a stage is not just a row: it owns a
 * claimed task and a live worker session, and both have to be retired with it.
 * A session left behind holds a reservation that no longer exists and cannot
 * accept a build (#458).
 */
export function clearFlowdownCompileDispatches(jobId: string): FlowdownCompileDispatch[] {
  const db = getDb();
  const cleared = db
    .prepare(
      `SELECT jobId, stage, taskId, sourceHash, planHash, reservedAt
       FROM flow_compile_dispatches
      WHERE jobId = ?`,
    )
    .all(...sqlParams(jobId)) as FlowdownCompileDispatch[];
  db.prepare("DELETE FROM flow_compile_dispatches WHERE jobId = ?").run(...sqlParams(jobId));
  return cleared;
}

/**
 * Whether the task a compiler stage was reserved for has finished for good, so
 * the stage can never accept another build (#763).
 *
 * The reservation outlives its task: nothing releases it when the task
 * completes, because the single-compiler rule holds for the whole seal. A done
 * task cannot be retried and a missing one cannot be claimed, so no worker can
 * ever bring such a stage back; only a re-seal can open a fresh one. Every
 * other status is still a live lane: `failed` and `dropped` come back through
 * task_retry, and `cancelled` through job_resume.
 *
 * Compiler stages only. A planner stage's `done` is the success the compiler
 * stage is dispatched on, and a complex compile needs it to stay reserved.
 */
export function isFinishedFlowdownCompilerTask(task: { status: string } | null | undefined): boolean {
  return !task || task.status === "done";
}

/**
 * Clear the compiler stage when its task has finished (see
 * {@link isFinishedFlowdownCompilerTask}), and return what was cleared so the
 * caller can retire what held it. A re-seal of a live run refreshes the stages
 * that are still in flight; a finished one has nothing in flight to keep, and
 * refreshing it carried a dead reservation onto the new seal, which refused
 * every fresh worker and every build after it (#763).
 */
export function clearFinishedFlowdownCompilerDispatch(jobId: string): FlowdownCompileDispatch[] {
  const dispatch = getFlowdownCompileDispatch(jobId, "compiler");
  if (!dispatch) {
    return [];
  }
  const task = getDb()
    .prepare("SELECT status FROM tasks WHERE id = ? AND jobId = ?")
    .get(...sqlParams(dispatch.taskId, jobId)) as { status: string } | undefined;
  if (!isFinishedFlowdownCompilerTask(task)) {
    return [];
  }
  releaseFlowdownCompileDispatch(jobId, "compiler", dispatch.taskId);
  return [dispatch];
}

/**
 * Rebind an in-flight compile lane after the operator has re-sealed the source.
 * The task and worker session stay intact, while clearing planHash unlocks the
 * coordinator-owned plan for the amended decision before acceptance resumes.
 * Call {@link clearFinishedFlowdownCompilerDispatch} first: a finished stage is
 * not in flight.
 */
export function refreshFlowdownCompileDispatches(jobId: string, sourceHash: string): void {
  getDb()
    .prepare(
      `UPDATE flow_compile_dispatches
        SET sourceHash = ?, planHash = NULL, reservedAt = ?
      WHERE jobId = ?`,
    )
    .run(...sqlParams(sourceHash, Date.now(), jobId));
}

export function bindFlowdownCompilePlan(input: {
  jobId: string;
  taskId: string;
  planHash: string;
}): FlowdownCompileDispatch | null {
  getDb()
    .prepare(
      `UPDATE flow_compile_dispatches
        SET planHash = ?
      WHERE jobId = ?
        AND stage = 'compiler'
        AND taskId = ?
        AND planHash IS NULL`,
    )
    .run(...sqlParams(input.planHash, input.jobId, input.taskId));
  return getFlowdownCompileDispatch(input.jobId, "compiler");
}

export type FlowdownCompileContextVerification =
  | { ok: true; path: string; planHash: string }
  | { ok: false; reason: string };

const REQUIRED_PLAN_SECTIONS = [
  "1. Source and intent",
  "2. Resolved dependencies and ingress",
  "3. Non-default design and safety decisions",
  "4. Acceptance cases",
  "5. Build constraints",
] as const;
const MAX_COMPILE_CONTEXT_SAFETY_BYTES = 32 * 1024;

export function verifyFlowdownCompileContext(job: Job, sourceHash: string): FlowdownCompileContextVerification {
  const workspace = job.workspaces.find((candidate) => candidate.provider === "local" && Boolean(candidate.uri));
  if (!workspace?.uri) {
    return {
      ok: false,
      reason: "The Flowdown job has no local Workspace for its compile context.",
    };
  }
  const planPath = path.join(workspace.uri, workspace.path ?? "", "plan.md");
  let plan: string;
  try {
    plan = fs.readFileSync(planPath, "utf8");
  } catch {
    return { ok: false, reason: "The canonical plan.md compile context has not been persisted." };
  }
  if (Buffer.byteLength(plan, "utf8") > MAX_COMPILE_CONTEXT_SAFETY_BYTES) {
    return {
      ok: false,
      reason:
        "The plan.md exceeds the 32 KiB safety limit. Keep it as a concise decision hand-off and reference the sealed source, typed reports and selected example instead of copying them.",
    };
  }

  let lastSectionOffset = -1;
  for (const section of REQUIRED_PLAN_SECTIONS) {
    const matches = [...plan.matchAll(new RegExp(`^###\\s+${escapeRegExp(section)}\\s*$`, "gim"))];
    if (matches.length !== 1 || (matches[0].index ?? -1) <= lastSectionOffset) {
      return {
        ok: false,
        reason: `The compact plan.md must contain the five canonical sections once and in order; '${section}' is missing, duplicated or out of order.`,
      };
    }
    lastSectionOffset = matches[0].index ?? lastSectionOffset;
  }
  if (!/(?:^|\n)\s*(?:[-*]\s*)?status\s*:\s*`?ready`?\s*(?:\n|$)/iu.test(plan)) {
    return {
      ok: false,
      reason: "The compact plan.md must mark `status: ready` in its canonical front matter.",
    };
  }
  const recordedSourceHash = plan
    .match(/(?:^|\n)\s*(?:[-*]\s*)?(?:(?:source\s+)?sha-?256|sourceHash)\s*:\s*`?([a-f0-9]{64})`?/iu)?.[1]
    ?.toLowerCase();
  if (recordedSourceHash !== sourceHash.toLowerCase()) {
    return {
      ok: false,
      reason:
        "The compact plan.md must carry the current sealed FLOW.md source hash as `sourceHash: <sha256>` in its canonical front matter.",
    };
  }
  if (/\bTBD\b/iu.test(plan)) {
    return { ok: false, reason: "The compact plan.md still contains a TBD placeholder." };
  }
  return {
    ok: true,
    path: planPath,
    planHash: createHash("sha256").update(plan).digest("hex"),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
