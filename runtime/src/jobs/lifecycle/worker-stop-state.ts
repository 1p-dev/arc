import { isSessionHalted } from "../../gateway/session-lifecycle-state.js";
import { workerCancellationRequested } from "../store/worker-ledger.js";

/**
 * Is a stop standing on this worker?
 *
 * Two stores hold a stop, and a worker can be under either without the other:
 *
 * - `cancelled`: the ledger row, set by `worker_cancel` and by a job
 *   cancellation. The task tools refuse the worker until a job resume revives
 *   the row.
 * - `halted`: the session row, set by a manager's stop of the branch the
 *   worker is in (`agents/session-branch-halt.ts`), whose notice tells it to
 *   do nothing more until its own manager resumes it. A worker under a plain
 *   `oc_subagents` kill is halted and not cancelled.
 *
 * While either stands, nothing the runtime sends of its own accord may tell
 * the worker to carry on: the silent-exit reminder and the restart nudge both
 * ask here. On the dev host (2026-11-11) the reminder read only the ledger.
 */
export type StandingWorkerStop = "cancelled" | "halted";

export function standingWorkerStop(workerSessionKey: string): StandingWorkerStop | undefined {
  if (workerCancellationRequested(workerSessionKey)) {
    return "cancelled";
  }
  return isSessionHalted(workerSessionKey) ? "halted" : undefined;
}
