// Is anything on this job actually running right now?
//
// The task board says `claimed` or `planning` while a worker holds a task,
// and nothing at all once the worker has called task_complete -- yet the
// worker's session may still be mid-turn, and the coordinator may be mid-turn
// dispatching the next batch. Every escalation to the operator (the resume
// cap, the bail-out) used to read the board alone, so a job that was visibly
// progressing was flagged "awaiting operator action" (#722, and the same
// alerts on 2026-08-02 and 2026-08-17). This module is the second signal:
// the worker ledger and the transcripts, judged with the same liveness window
// the stuck-claim reaper already trusts.

import type { Run, Task, WorkerRun } from "../../orchestration/types.js";
import { transcriptAgeMs } from "../model/coordination-context.js";
import { listWorkerRuns } from "../store/worker-ledger.js";
import { hasInFlightTask } from "./reconciliation.js";
import { WORKER_LIVENESS_MS } from "./timings.js";

const LIVE_WORKER_STATUSES: ReadonlyArray<WorkerRun["status"]> = ["spawning", "running"];

export type LiveWorkClock = {
  now?: () => number;
  transcriptAge?: (sessionKey: string) => number | null;
  livenessMs?: number;
};

function ageOf(iso: string | undefined, now: number): number | null {
  if (!iso) {
    return null;
  }
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? now - ms : null;
}

/**
 * A ledger row counts as live only while something proves the session is
 * still moving: a transcript written inside the liveness window, a ledger
 * touch inside it, or a spawn so recent the transcript may not exist yet.
 * A `running` row whose ending hook never fired (a restart mid-flight) ages
 * out of this by itself, so it cannot keep a job from ever escalating.
 */
export function isWorkerRunLive(worker: WorkerRun, clock: LiveWorkClock = {}): boolean {
  if (!LIVE_WORKER_STATUSES.includes(worker.status)) {
    return false;
  }
  const now = clock.now?.() ?? Date.now();
  const livenessMs = clock.livenessMs ?? WORKER_LIVENESS_MS;
  const transcript = (clock.transcriptAge ?? transcriptAgeMs)(worker.workerSessionKey);
  if (transcript !== null && transcript < livenessMs) {
    return true;
  }
  const touched = ageOf(worker.lastSeenAt ?? worker.linkedAt, now);
  if (touched !== null && touched < livenessMs) {
    return true;
  }
  const spawned = ageOf(worker.spawnedAt, now);
  return spawned !== null && spawned < livenessMs;
}

export function listLiveWorkerRuns(
  params: { jobId: string; runId?: string; workerRuns?: WorkerRun[] },
  clock: LiveWorkClock = {},
): WorkerRun[] {
  const rows =
    params.workerRuns ??
    listWorkerRuns({ jobId: params.jobId, runId: params.runId, status: [...LIVE_WORKER_STATUSES] });
  return rows.filter((worker) => isWorkerRunLive(worker, clock));
}

/**
 * The coordinator is live while an active run's coordinator transcript was
 * written inside the liveness window: it is mid-turn, and a resume into that
 * session is a nudge it will read when it is done, not a rescue.
 */
export function hasLiveCoordinator(runs: Run[], clock: LiveWorkClock = {}): boolean {
  const livenessMs = clock.livenessMs ?? WORKER_LIVENESS_MS;
  const transcriptAge = clock.transcriptAge ?? transcriptAgeMs;
  return runs.some((run) => {
    if (run.status !== "active" || !run.coordinatorSessionKey) {
      return false;
    }
    const age = transcriptAge(run.coordinatorSessionKey);
    return age !== null && age < livenessMs;
  });
}

export type LiveWork = { live: true; reason: string } | { live: false };

/**
 * One answer for every path that is about to tell the operator a job needs
 * them: is the job, in fact, still working? Order is cheapest first and the
 * reason names the signal, so the log line says which one held the alert.
 */
export function detectLiveWork(
  params: { jobId: string; tasks: Task[]; runs: Run[]; workerRuns?: WorkerRun[] },
  clock: LiveWorkClock = {},
): LiveWork {
  if (hasInFlightTask(params.tasks)) {
    return { live: true, reason: "a task is claimed or planning" };
  }
  const workers = listLiveWorkerRuns({ jobId: params.jobId, workerRuns: params.workerRuns }, clock);
  if (workers.length > 0) {
    const worker = workers[0];
    return { live: true, reason: `worker ${worker.id} is ${worker.status} on task ${worker.taskId}` };
  }
  if (hasLiveCoordinator(params.runs, clock)) {
    return { live: true, reason: "the coordinator transcript is fresh" };
  }
  return { live: false };
}
