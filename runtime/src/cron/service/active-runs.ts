import type { CronRunErrorKind, CronRunStatus } from "../types.js";
import type { CronServiceState } from "./state.js";
import { timeoutErrorMessage } from "./timeout-policy.js";

/**
 * Registry of in-flight cron executions, keyed by job id (#195).
 *
 * Removing or disabling a schedule used to stop only the *next* run: the timer
 * was re-armed and the store rewritten while the callback already executing
 * kept going to completion, with no handle anywhere to reach it. The abort
 * plumbing that timeouts use already reaches the isolated agent turn and the
 * model call, so cancellation reuses it -- the only thing that was missing is
 * somewhere to keep the controller between starting a run and cancelling it.
 *
 * Keying by job id is safe because a job's own running marker
 * (`CronJobState.runningAtMs`) already prevents two concurrent executions of
 * the same schedule, so one controller per id cannot collide.
 */

/**
 * Prefix that marks an abort as a deliberate cancellation rather than a
 * timeout. The reason travels on `AbortSignal.reason`, which is the only
 * channel available to code that sees the signal and not the canceller.
 */
const CANCELLED_RUN_PREFIX = "cron: run cancelled";

/** Human-readable abort reason for a cancellation, e.g. "schedule removed". */
export function cancelledRunMessage(reason: string): string {
  return `${CANCELLED_RUN_PREFIX} (${reason})`;
}

/** True when an abort reason came from a cancellation rather than a timeout. */
export function isCancelledRunReason(reason: unknown): reason is string {
  return typeof reason === "string" && reason.startsWith(CANCELLED_RUN_PREFIX);
}

/**
 * Outcome for a run that ended because its signal aborted.
 *
 * Three cases, not two. A cancelled run is reported as `skipped`, not `error`:
 * the operator stopped it, so it must not increment the consecutive-error
 * count, trip the failure alert or earn a backoff slot. This run's own ceiling
 * is an `error` classified `timeout`, which is what lets a notice name the
 * ceiling. Anything else that aborted the signal -- a gateway drain, a
 * shutdown -- is an ordinary failure with no ceiling to claim.
 */
export function abortedRunOutcome(reason: unknown): {
  status: CronRunStatus;
  error: string;
  errorKind?: CronRunErrorKind;
} {
  if (isCancelledRunReason(reason)) {
    return { status: "skipped", error: reason };
  }
  if (reason === timeoutErrorMessage()) {
    return { status: "error", error: timeoutErrorMessage(), errorKind: "timeout" };
  }
  // An abort with no reason of its own: a gateway drain, a shutdown, a signal
  // handed in from outside. It keeps the error text every caller and run log
  // already reads, but carries no `timeout` classification, because it is not
  // known that a ceiling fired and the owner must not be told one did.
  return { status: "error", error: timeoutErrorMessage() };
}

export function registerActiveRun(state: CronServiceState, jobId: string, controller: AbortController): void {
  state.activeRuns.set(jobId, controller);
}

/**
 * Drop a finished run from the registry, but only if it is still the current
 * one. Guards against a late `finally` from a superseded run evicting the
 * controller of the execution that replaced it.
 */
export function releaseActiveRun(state: CronServiceState, jobId: string, controller: AbortController): void {
  if (state.activeRuns.get(jobId) === controller) {
    state.activeRuns.delete(jobId);
  }
}

/**
 * Abort the in-flight execution of one schedule, if any. Returns true when a
 * run was actually cancelled, so callers can log honestly rather than claiming
 * a cancellation that had nothing to cancel.
 */
export function cancelActiveRun(state: CronServiceState, jobId: string, reason: string): boolean {
  const controller = state.activeRuns.get(jobId);
  if (!controller) {
    return false;
  }
  state.activeRuns.delete(jobId);
  if (!controller.signal.aborted) {
    controller.abort(cancelledRunMessage(reason));
  }
  return true;
}
