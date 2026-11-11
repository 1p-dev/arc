import { deliverPassiveSystemEntry } from "../../agents/session-input/passive-entry.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { findClaimedTasksForSession } from "../store/task-sessions.js";

/**
 * What a job resume tells each worker it revives: the stop is over.
 *
 * A stopped worker's transcript ends on its stop. A hard `worker_cancel` leaves
 * two entries there, the halt's `manager-stop` ("do nothing more until your
 * manager tells you to resume") and the cancel's `worker-cancelled` ("the task
 * tools refuse a cancelled worker"); a job cancellation leaves its own stop.
 * The resume reversed all of that in the stores, the ledger row and the halt,
 * and wrote nothing the worker could read. On the dev host (2026-11-11) a
 * revived worker therefore refused its coordinator's "carry on", rightly: a
 * teammate's message does not outrank the runtime's entry. Then the
 * silent-exit reminder told it to close a task its transcript said it could
 * not close.
 *
 * So the resume writes the counterpart, the way the cancel wrote its notice: a
 * typed entry, `worker-resumed`, runtime-written only, through
 * `deliverPassiveSystemEntry`. It starts no turn. It is in the transcript
 * before the coordinator's next message, which is what brings the worker back.
 */

/** How long the resume waits for one notice; a worker still inside a turn keeps its lane. */
const NOTICE_WAIT_MS = 5_000;

export type WorkerResumedNotice = {
  workerSessionKey: string;
  jobId: string;
  /** The session that asked for the resume. Absent for the job page's Resume, which is the operator's. */
  resumedBy?: string;
  reason: string;
  /** When the job was resumed, as an ISO time. */
  resumedAt: string;
};

/**
 * The entry's text: who resumed the job, that every earlier stop in the chat
 * is ended, what the task tools now do, and what the worker still holds. Each
 * line is read from state when it is written, so none of it is a promise.
 */
export function buildWorkerResumedNoticeText(
  notice: Pick<WorkerResumedNotice, "jobId" | "resumedBy" | "reason" | "resumedAt">,
  claimedTaskIds: readonly string[],
): string {
  const who = notice.resumedBy ?? "The operator";
  const held =
    claimedTaskIds.length > 0
      ? `${claimedTaskIds.length === 1 ? "Task" : "Tasks"} ${claimedTaskIds.join(", ")} ${
          claimedTaskIds.length === 1 ? "is" : "are"
        } still claimed by you: you may carry on. A tool call the stop cut did not finish, so check what it left first.`
      : "You hold no claimed task in this job now: wait for the job's coordinator to give you one.";
  return [
    `The stop on your work in job ${notice.jobId} is over: ${who} resumed the job at ${notice.resumedAt}.`,
    `Reason: ${notice.reason}`,
    "This ends every earlier notice in this chat that told you to stop or do nothing more, whoever it said could resume you.",
    "task_complete, task_fail, task_drop and task_log take your calls again.",
    held,
  ].join("\n");
}

/**
 * Write the notice into the worker's transcript without starting a turn.
 * Answers whether it is there, or queued in the session's lane behind a turn
 * still running. False for a worker that has never run: it has no transcript,
 * and no stop was written into it either.
 */
export async function tellRevivedWorker(notice: WorkerResumedNotice): Promise<boolean> {
  const claimedTaskIds = findClaimedTasksForSession(notice.workerSessionKey)
    .filter((task) => task.jobId === notice.jobId)
    .map((task) => task.id);
  const delivery = deliverPassiveSystemEntry({
    sessionKey: notice.workerSessionKey,
    idempotencyKey: `worker-resumed:${notice.jobId}:${notice.workerSessionKey}:${notice.resumedAt}`,
    type: "worker-resumed",
    text: buildWorkerResumedNoticeText(notice, claimedTaskIds),
    severity: "info",
    data: {
      jobId: notice.jobId,
      taskIds: claimedTaskIds,
      reason: notice.reason,
      resumedBy: notice.resumedBy ?? "operator",
    },
  });
  try {
    const outcome = await withTimeout(() => delivery, { timeoutMs: NOTICE_WAIT_MS, label: "worker resume notice" });
    return outcome !== "skipped";
  } catch (error) {
    if (error instanceof TimeoutError) {
      // In the session's lane, behind a turn that is still running: it is
      // written when the lane frees, and the resume does not wait for that.
      void delivery.catch(() => undefined);
      return true;
    }
    throw error;
  }
}
