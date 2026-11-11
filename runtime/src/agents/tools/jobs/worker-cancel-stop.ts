import { loadConfig } from "../../../config/config.js";
import { appendSystemEntryInSessionLane } from "../../../gateway/system-entry.js";
import { TimeoutError, withTimeout } from "../../../infra/timeout.js";
import type { HardStopTermination } from "../../../jobs/model/termination-state.js";
import { deliverPassiveSystemEntry } from "../../session-input/passive-entry.js";
import { stopSessionByKey, type SessionKeyStopResult } from "../../subagent-control.js";

/**
 * What `worker_cancel` does to the worker's session, beside the ledger row.
 *
 * It is the brake (operator ruling, 2026-11-11: "the hard abort should mean
 * 'hard abort', it should stop"). Until then it queued a "Stop work now"
 * message behind the worker's running turn, and on the dev host a cancelled
 * worker kept working for 99 seconds until that turn ended. A stop an agent
 * can act on in its own time is what a message to it is for.
 *
 * Two effects, in this order:
 *
 * - the stop: the same one `oc_subagents` `kill` makes (`stopSessionByKey`),
 *   so the worker's turn is cut, what it started below stops, and the halt
 *   keeps its timers, queued inputs and background commands from starting it
 *   again. Nothing new aborts anything here.
 * - the notice: why, as a typed entry that starts no turn
 *   (`session-input/passive-entry.ts`). The worker reads it on whatever turn
 *   it next has; nothing wakes it to read it.
 */

/** How long the cancel waits for its notice to be written behind the stopped run. */
const NOTICE_WAIT_MS = 5_000;

/**
 * What became of the notice: written with no turn, joined to a turn the stop
 * did not end, still queued behind the stopped run when the cancel stopped
 * waiting, or not written (the tool then says why: a worker that has never
 * run has no transcript to write to).
 */
export type WorkerCancelNoticeOutcome = "recorded" | "joined_running_turn" | "queued" | "not_recorded";

export type WorkerCancelNotice = {
  workerSessionKey: string;
  cancelledBy: string;
  reason: string;
  jobId: string;
  taskId: string;
  termination: HardStopTermination;
  idempotencyKey: string;
};

export type WorkerCancelDeps = {
  /** Cut the worker's turn and halt its branch; the session is kept. */
  stopWorker: (params: { sessionKey: string; stopperKey?: string }) => Promise<SessionKeyStopResult>;
  /** Tell the worker why, without starting a turn. */
  tellWorker: (notice: WorkerCancelNotice) => Promise<WorkerCancelNoticeOutcome>;
};

/** The entry's text: who, why, what happened to its run, and what the task tools now do. */
export function buildWorkerCancelledNoticeText(
  notice: Pick<WorkerCancelNotice, "cancelledBy" | "reason" | "taskId" | "termination">,
): string {
  return [
    `Your work on task ${notice.taskId} was cancelled by ${notice.cancelledBy}.`,
    `Reason: ${notice.reason}`,
    ...(notice.termination === "aborted"
      ? ["Your run was stopped at once: any tool call that was still running did not finish."]
      : notice.termination === "failed"
        ? ["Stop work now."]
        : []),
    "Do nothing more on that task, and do not call task_complete, task_fail, task_drop or task_log for it: they are refused for a cancelled worker.",
  ].join("\n");
}

async function tellWorker(notice: WorkerCancelNotice): Promise<WorkerCancelNoticeOutcome> {
  // The helper answers "appended" for a write it only started, so the write
  // itself is kept here: a session with no transcript yet refuses it.
  let written: ReturnType<typeof appendSystemEntryInSessionLane> | undefined;
  const settle = async (): Promise<WorkerCancelNoticeOutcome> => {
    const outcome = await deliverPassiveSystemEntry(
      {
        sessionKey: notice.workerSessionKey,
        idempotencyKey: notice.idempotencyKey,
        type: "worker-cancelled",
        text: buildWorkerCancelledNoticeText(notice),
        severity: "info",
        data: {
          jobId: notice.jobId,
          taskId: notice.taskId,
          reason: notice.reason,
          cancelledBy: notice.cancelledBy,
          termination: notice.termination,
        },
      },
      {
        append: (entry) => (written = appendSystemEntryInSessionLane(entry)),
        // A run that was just cut drains nothing more: the entry is recorded
        // behind it. Only a turn the stop did not end can still take it.
        ...(notice.termination === "aborted" ? { steer: () => false } : {}),
      },
    );
    if (outcome === "steered") {
      return "joined_running_turn";
    }
    if (!written) {
      throw new Error("the worker's session was not found");
    }
    const result = await written;
    if (!result.ok) {
      throw new Error(result.error ?? "the notice could not be written");
    }
    return "recorded";
  };
  const delivery = settle();
  try {
    return await withTimeout(() => delivery, { timeoutMs: NOTICE_WAIT_MS, label: "worker cancel notice" });
  } catch (error) {
    if (error instanceof TimeoutError) {
      // Still in the session's lane, behind a run that is letting go: it is
      // written when the lane frees, and the cancel does not wait for that.
      void delivery.catch(() => undefined);
      return "queued";
    }
    throw error;
  }
}

export const defaultWorkerCancelDeps: WorkerCancelDeps = {
  stopWorker: ({ sessionKey, stopperKey }) => stopSessionByKey({ cfg: loadConfig(), sessionKey, stopperKey }),
  tellWorker,
};
