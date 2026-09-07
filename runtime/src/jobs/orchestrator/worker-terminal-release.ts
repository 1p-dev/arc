/**
 * Release a task claim when its worker ends terminally (#502).
 *
 * The gap this closes: a worker that dies with a terminal model failure -- the
 * customer's case was every Anthropic model rate-limited, failing in seconds --
 * leaves a ledger row saying exactly that, and nothing at the job layer reads
 * it. The task stays `claimed` until the fifteen-minute sweep, which then
 * labels a cleanly-recorded failure "agent likely died" because its classifier
 * sees only liveness signals, and starts a recovery ladder whose first rung is
 * "retry as-is" straight back into the exhausted provider.
 *
 * So the job layer consults the ledger, which is the authority on how a worker
 * ended, rather than inferring it from silence. Deliberately narrow: only a
 * ledger status of `failed` releases. `ok` means the worker finished its turn
 * and may legitimately still hold the claim (it reports through its own
 * tools), and `cancelled` covers kill/reset/delete, which have their own
 * paths. Releasing on anything broader would turn a fix for stuck claims into
 * a source of lost work.
 *
 * WHICH ending it was is a second question, and the ledger cannot answer it: a
 * worker the operator stopped by hand ends exactly like one that died quietly,
 * so both were reported as "ended without reporting" and the coordinator wrote
 * memory about an early-exit pattern that was two operator stops (2026-09-07,
 * the vault-and-approvals incident). The gateway's structured abort reason
 * settles it, and an operator stop releases the claim with its own sentence
 * and its own task reason.
 */

import type { AbortReason } from "../../agents/abort-reason.js";
import { clearWorkerInFlight } from "../../agents/announce-suppression/worker-inflight.js";
import { takeRecentSessionAbort } from "../../agents/session-abort-record.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { appendActivity, buildActivity } from "../store/activities.js";
import { findClaimedTasksForSession, recordTaskSession } from "../store/task-sessions.js";
import { updateTaskFields } from "../store/tasks.js";
import { getWorkerRunBySession, workerStatusFromHookOutcome } from "../store/worker-ledger.js";
import { type SessionInputDeliverFn, wakeCoordinatorForTaskEvent } from "./coordinator-wake.js";
import { markAttemptTerminallyReleased } from "./task-attempt-terminal.js";

const log = getTaggedLogger("worker-terminal-release");

/** What the task board records when a worker dies without reporting. */
function failureReason(error: string | null | undefined): string {
  const detail = (error ?? "").trim();
  return detail ? `Worker ended without reporting: ${detail}` : "Worker ended without reporting a terminal outcome.";
}

/** The two structured aborts that mean a person pressed Stop. */
const OPERATOR_STOP_REASONS: ReadonlySet<AbortReason> = new Set<AbortReason>(["user_stop", "stop_command"]);

/** What the board records instead, when the ending was the operator's doing. */
export const OPERATOR_STOP_RESULT = "Worker stopped by the operator.";

/**
 * The machine-readable half, carried to the coordinator beside the sentence so
 * the recovery ladder is not walked over an ending nobody's code caused. A
 * retry after this is the coordinator's choice, not an automatic rung.
 */
export const OPERATOR_STOP_TASK_REASON = "operator_stop";

/**
 * Fail any task still claimed by a worker session whose ledger row is terminal.
 *
 * Returns the tasks released. Safe to call for every ended worker: a session
 * with no ledger row, a non-failed row, or no claimed task is a no-op.
 */
export async function releaseClaimsForTerminalWorker(params: {
  workerSessionKey: string | undefined;
  /** The `subagent_ended` verdict, for the case the ledger cannot answer. */
  hookOutcome?: string;
  hookError?: string;
  deliver?: SessionInputDeliverFn;
}): Promise<Array<{ jobId: string; taskId: string }>> {
  const sessionKey = params.workerSessionKey?.trim();
  if (!sessionKey) {
    return [];
  }

  // The ledger is the authority on HOW the worker ended -- consult it rather
  // than trusting the event alone, so this stays correct if a later consumer
  // terminalises the row differently.
  const run = getWorkerRunBySession(sessionKey);

  const claimed = findClaimedTasksForSession(sessionKey);
  if (claimed.length === 0) {
    return [];
  }

  // Zendesk 2666: `workerSessionKey` is UNIQUE, so a reused worker keeps ONE
  // row, pinned to the first task it ran, and a self-claim never re-points it.
  // On the tenant that row was `done` from a task ninety minutes earlier, so a
  // worker killed by five 429s released nothing and sat claimed for the full
  // fifteen minutes. The hook that just fired is the only witness to THIS
  // ending, so it is used where the row cannot speak, and nowhere else.
  const hookSaysFailed =
    params.hookOutcome !== undefined && workerStatusFromHookOutcome(params.hookOutcome) === "failed";

  // Did a person stop this worker? The hook cannot say -- its vocabulary is
  // `subagent-complete` / `error` / `killed` -- so the gateway's structured
  // abort reason is read instead. Read once, after the no-claims exit, so a
  // worker that ended holding nothing does not spend the record; and read
  // BEFORE the loop so two claims released together tell the same story.
  const operatorStop = OPERATOR_STOP_REASONS.has(takeRecentSessionAbort(sessionKey)?.reason ?? "unknown");

  const released: Array<{ jobId: string; taskId: string; title: string; reason: string }> = [];

  for (const task of claimed) {
    // When the row IS about this task the narrow contract above stands
    // unchanged: only a ledger status of `failed` releases it.
    const rowDescribesThisClaim = run?.taskId === task.id;
    const endedInFailure = rowDescribesThisClaim ? run?.status === "failed" : hookSaysFailed;
    if (!endedInFailure) {
      continue;
    }
    const reason = operatorStop
      ? OPERATOR_STOP_RESULT
      : failureReason(rowDescribesThisClaim ? run?.error : params.hookError);
    const completedAt = new Date().toISOString();
    await updateTaskFields(task.jobId, task.id, { status: "failed", completedAt, result: reason });
    await appendActivity(
      task.jobId,
      buildActivity(task.jobId, task.id, "failed", task.assignedTo ?? "worker", reason.slice(0, 120), sessionKey),
    );
    recordTaskSession({
      jobId: task.jobId,
      taskId: task.id,
      sessionKey,
      role: "fail",
      agentId: task.assignedTo ?? "worker",
      message: reason.slice(0, 200),
    });
    if (operatorStop) {
      // The stopped turn can outlive the exec that carried it -- seven seconds,
      // in the 0.3.206 probe -- and its `task_fail` would otherwise overwrite
      // this row with a SIGTERM the operator caused. The attempt is closed;
      // the task tools refuse a report belonging to it.
      markAttemptTerminallyReleased(task, reason);
    }
    released.push({ jobId: task.jobId, taskId: task.id, title: task.title, reason });
    log.warn(
      { evt: "task-released-on-worker-terminal", job: task.jobId, task: task.id, session: sessionKey },
      reason.slice(0, 200),
    );
  }

  if (released.length === 0) {
    return [];
  }

  clearWorkerInFlight(sessionKey);

  // Wake the coordinator with the TRUE reason, now, rather than leaving it to
  // discover a mislabelled reset a quarter of an hour later. Best-effort: a
  // wake failure must not strand the release that already happened.
  //
  // The wake is fire-and-forget (it schedules its own delivery and returns
  // void), so there is nothing to await here; the try/catch covers the
  // synchronous part, which is the auto-bump mark that stops the coordinator
  // being told twice.
  for (const { jobId, taskId, title, reason } of released) {
    try {
      wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        taskTitle: title,
        eventType: "failed",
        reason,
        ...(operatorStop ? { taskReason: OPERATOR_STOP_TASK_REASON } : {}),
        workerSessionKey: sessionKey,
        ...(params.deliver ? { sessionInputDeliver: params.deliver } : {}),
        logger: log,
      });
    } catch (err) {
      log.warn({ evt: "task-released-wake-failed", job: jobId, task: taskId }, (err as Error)?.message ?? String(err));
    }
  }

  return released.map(({ jobId, taskId }) => ({ jobId, taskId }));
}
