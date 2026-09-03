/**
 * Undo a job cancellation.
 *
 * Cancelling a job is a pause, not a demolition. `job_cancel` flips statuses
 * and sends workers a cooperative stop; it deletes nothing. Runs, tasks, the
 * worker ledger, every worker session and transcript, and the job workspace all
 * survive it intact. So there is no state-integrity reason a cancelled job
 * cannot be picked back up, and the old refusal ("cancelled or archived jobs
 * need a new run/job") threw away a coordinator's whole context to work around
 * a restriction that was never load-bearing.
 *
 * This module is the single place that reverses it, so `job_resume`, the RPC
 * surface and any future caller cannot drift into subtly different revivals.
 *
 * ## Why the restored statuses are what they are
 *
 * We do not record each entity's pre-cancellation status, and deliberately do
 * not add a column to do so: what a resumed job needs is work that is RUNNABLE
 * again, not a byte-exact rewind. Each restored status is chosen to be the safe
 * runnable equivalent.
 *
 * - **Runs.** The newest cancelled run returns to `active` so `resumeJob`
 *   injects into its existing `coordinatorSessionKey` and the coordinator keeps
 *   its context; older cancelled runs return to `pending` so they queue behind
 *   it rather than racing it with a second coordinator. One active run per job
 *   is what the lane discipline expects.
 * - **Tasks.** Everything cancelled returns to `pending`, with `completedAt`
 *   and the "Cancelled: ..." result cleared. `pending` is re-dispatchable, and
 *   it is the honest status for a task whose worker was stopped mid-flight. A
 *   task that was `approved` loses that approval and will be re-approved, which
 *   fails safe: it asks again rather than assuming consent that predates the
 *   cancellation.
 * - **Workers.** Handled by `reviveCancelledWorkerRuns`, which returns the rows
 *   to `running` so the coordinator steers the sessions it already has.
 *
 * Terminal-by-their-own-outcome entities are never touched: `done`, `failed`
 * and `dropped` describe what actually happened and are not the cancellation's
 * doing. Reviving them would redo finished work or resurrect real failures.
 */

import type { Run, Task } from "../../orchestration/types.js";
import { listRuns, saveRuns } from "../store/runs.js";
import { listTasks, saveTasks } from "../store/tasks.js";
import { reviveCancelledWorkerRuns } from "../store/worker-ledger.js";

export type JobReviveSummary = {
  runsRevived: number;
  tasksRevived: number;
  workersRevived: number;
  /** The run the coordinator will continue in, when there was one to revive. */
  activeRunId?: string;
  workerSessionKeys: string[];
};

/** True when this run was closed by a cancellation rather than its own outcome. */
function isCancelled(entity: { status: string }): boolean {
  return entity.status === "cancelled";
}

function newestFirst(a: Run, b: Run): number {
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

export async function reviveCancelledJobWork(params: { jobId: string; reason: string }): Promise<JobReviveSummary> {
  const [runs, tasks] = await Promise.all([listRuns(params.jobId), listTasks(params.jobId)]);

  const cancelledRuns = runs.filter(isCancelled).toSorted(newestFirst);
  // Never introduce a second active run: if one somehow survived the
  // cancellation, the revived runs all queue as pending behind it.
  const hasLiveRun = runs.some((run) => run.status === "active");
  let activeRunId: string | undefined;
  cancelledRuns.forEach((run, index) => {
    const takesOver = index === 0 && !hasLiveRun;
    run.status = takesOver ? "active" : "pending";
    if (takesOver) {
      activeRunId = run.id;
    }
    // Drop the cancellation epitaph; leaving it would report a live run as
    // "Cancelled: ..." in job_status and every run listing.
    if (run.summary?.startsWith("Cancelled:")) {
      run.summary = undefined;
    }
  });

  const revivedTasks: Task[] = tasks.filter(isCancelled);
  for (const task of revivedTasks) {
    task.status = "pending";
    task.completedAt = undefined;
    if (task.result?.startsWith("Cancelled:")) {
      task.result = undefined;
    }
  }

  if (cancelledRuns.length > 0) {
    await saveRuns(params.jobId, runs);
  }
  if (revivedTasks.length > 0) {
    await saveTasks(params.jobId, tasks);
  }

  const workers = reviveCancelledWorkerRuns({ jobId: params.jobId });

  return {
    runsRevived: cancelledRuns.length,
    tasksRevived: revivedTasks.length,
    workersRevived: workers.revived,
    activeRunId,
    workerSessionKeys: workers.workerSessionKeys,
  };
}
