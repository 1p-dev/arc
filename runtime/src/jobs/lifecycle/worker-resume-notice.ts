import { recordPassiveSystemEntry } from "../../agents/session-input/passive-entry.js";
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
 * `recordPassiveSystemEntry`. It starts no turn. It is in the transcript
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

const MAX_REASON_CHARS = 300;

/**
 * The resumer's reason as one capped line. It is a caller's text inside an
 * entry the model reads as the runtime's own, so it cannot run on or start a
 * paragraph of its own.
 */
function oneLine(reason: string): string {
  const flat = reason.replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_CHARS ? `${flat.slice(0, MAX_REASON_CHARS - 1)}…` : flat;
}

/**
 * The entry's text: who resumed the job, that every earlier stop in the chat
 * is ended, what the task tools now do, and what the worker still holds, as
 * the board had it when the resume ran. A worker stopped by a job
 * cancellation holds nothing afterwards (its task went back to pending), and
 * only a hard stop cuts a tool call, so neither is said as a plain fact.
 */
export function buildWorkerResumedNoticeText(
  notice: Pick<WorkerResumedNotice, "jobId" | "resumedBy" | "reason" | "resumedAt">,
  claimedTaskIds: readonly string[],
): string {
  const who = notice.resumedBy ?? "The operator";
  const one = claimedTaskIds.length === 1;
  const held =
    claimedTaskIds.length > 0
      ? [
          "task_complete, task_fail, task_drop and task_log take your calls again.",
          `${one ? "Task" : "Tasks"} ${claimedTaskIds.join(", ")} ${one ? "is" : "are"} still claimed by you: you may carry on. ` +
            "If a tool call was running when the stop came, it did not finish, so check what it left first.",
        ]
      : [
          "The task tools no longer refuse you as a cancelled worker. " +
            "You hold no claimed task in this job now: wait for the job's coordinator to give you one.",
        ];
  return [
    `The stop on your work in job ${notice.jobId} is over: ${who} resumed the job at ${notice.resumedAt}.`,
    `Reason: ${oneLine(notice.reason)}`,
    "This ends every earlier notice in this chat that told you to stop or do nothing more, whoever it said could resume you.",
    ...held,
  ].join("\n");
}

/**
 * Write the notice into the worker's transcript without starting a turn.
 * Answers whether it is there, or queued in the session's lane behind a turn
 * still running (a write that then fails is not seen here). False when it
 * could not be written. A worker that has never run is one such: it has no
 * transcript, and no stop was written into it either.
 */
export async function tellRevivedWorker(notice: WorkerResumedNotice): Promise<boolean> {
  const claimedTaskIds = findClaimedTasksForSession(notice.workerSessionKey)
    .filter((task) => task.jobId === notice.jobId)
    .map((task) => task.id);
  const delivery = recordPassiveSystemEntry({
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
    await withTimeout(() => delivery, { timeoutMs: NOTICE_WAIT_MS, label: "worker resume notice" });
    return true;
  } catch (error) {
    if (error instanceof TimeoutError) {
      // In the session's lane, behind a turn that is still running: it is
      // written when the lane frees, and the resume does not wait for that.
      void delivery.catch(() => undefined);
      return true;
    }
    // Not written: no transcript, or the write itself failed.
    return false;
  }
}
