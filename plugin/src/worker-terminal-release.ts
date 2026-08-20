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
 */

import { type SessionInputDeliverFn, wakeCoordinatorForTaskEvent } from "./coordinator-wake.js";
import { getTaggedLogger } from "./log.js";
import { appendActivity, buildActivity, findClaimedTasksForSession, recordTaskSession, updateTaskFields } from "./registry.js";
import { clearWorkerInFlight } from "./tools/worker-inflight-tracker.js";
import { getWorkerRunBySession } from "./worker-ledger.js";

const log = getTaggedLogger("worker-terminal-release");

/** What the task board records when a worker dies without reporting. */
function failureReason(error: string | null | undefined): string {
  const detail = (error ?? "").trim();
  return detail
    ? `Worker ended without reporting: ${detail}`
    : "Worker ended without reporting a terminal outcome.";
}

/**
 * Fail any task still claimed by a worker session whose ledger row is terminal.
 *
 * Returns the tasks released. Safe to call for every ended worker: a session
 * with no ledger row, a non-failed row, or no claimed task is a no-op.
 */
export async function releaseClaimsForTerminalWorker(params: {
  workerSessionKey: string | undefined;
  deliver?: SessionInputDeliverFn;
}): Promise<Array<{ jobId: string; taskId: string }>> {
  const sessionKey = params.workerSessionKey?.trim();
  if (!sessionKey) return [];

  // The ledger is the authority on HOW the worker ended -- consult it rather
  // than trusting the event alone, so this stays correct if a later consumer
  // terminalises the row differently.
  const run = getWorkerRunBySession(sessionKey);
  if (!run || run.status !== "failed") return [];

  const claimed = findClaimedTasksForSession(sessionKey);
  if (claimed.length === 0) return [];

  const reason = failureReason(run.error);
  const released: Array<{ jobId: string; taskId: string }> = [];

  for (const task of claimed) {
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
    released.push({ jobId: task.jobId, taskId: task.id });
    log.warn(
      { evt: "task-released-on-worker-terminal", job: task.jobId, task: task.id, session: sessionKey },
      reason.slice(0, 200),
    );
  }

  clearWorkerInFlight(sessionKey);

  // Wake the coordinator with the TRUE reason, now, rather than leaving it to
  // discover a mislabelled reset a quarter of an hour later. Best-effort: a
  // wake failure must not strand the release that already happened.
  for (const { jobId, taskId } of released) {
    try {
      await wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        event: "failed",
        reason,
        workerSessionKey: sessionKey,
        ...(params.deliver ? { deliver: params.deliver } : {}),
      } as never);
    } catch (err) {
      log.warn(
        { evt: "task-released-wake-failed", job: jobId, task: taskId },
        (err as Error)?.message ?? String(err),
      );
    }
  }

  return released;
}
