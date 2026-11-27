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

/**
 * Prefix that marks an abort as a scheduler shutdown/reload interruption rather
 * than an operator cancellation or timeout. Interrupted runs must not be
 * recorded as "skipped" or "error" so one-shot and recurring jobs stay due for
 * the next scheduler start.
 */
const INTERRUPTED_RUN_PREFIX = "cron: run interrupted";

/** The error a run reports when its signal aborted for no reason it can name. */
export function abortedRunErrorMessage(): string {
  return "cron: job execution aborted before it finished";
}

/** Human-readable abort reason for a cancellation, e.g. "schedule removed". */
export function cancelledRunMessage(reason: string): string {
  return `${CANCELLED_RUN_PREFIX} (${reason})`;
}

/** True when an abort reason came from a cancellation rather than a timeout. */
export function isCancelledRunReason(reason: unknown): reason is string {
  return typeof reason === "string" && reason.startsWith(CANCELLED_RUN_PREFIX);
}

/** Human-readable abort reason for a scheduler-stop interruption. */
export function interruptedRunMessage(reason: string): string {
  return `${INTERRUPTED_RUN_PREFIX} (${reason})`;
}

/** True when an abort reason came from the scheduler stopping mid-run. */
export function isInterruptedRunReason(reason: unknown): reason is string {
  return typeof reason === "string" && reason.startsWith(INTERRUPTED_RUN_PREFIX);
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
  // handed in from outside. It says so. The old text ("... timed out") was kept
  // for a log line, but `applyJobResult` feeds this string to
  // `resolveFailoverReasonFromError`, where "timed out" is a timeout pattern,
  // so a drain reached the owner's chat as "Classified reason: timeout" through
  // the other channel while the ceiling claim itself was correctly withheld.
  return { status: "error", error: abortedRunErrorMessage() };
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

/**
 * Abort every in-flight execution owned by this scheduler (used when the
 * scheduler stops while startup catch-up, due jobs, or manual runs are still
 * running). Uses the interrupted prefix rather than the operator-cancel prefix
 * so the run is not recorded as "skipped" or allowed to disable a one-shot job.
 */
export function interruptAllActiveRuns(state: CronServiceState, reason: string): number {
  const entries = [...state.activeRuns.entries()];
  state.activeRuns.clear();
  let interrupted = 0;
  for (const [, controller] of entries) {
    if (!controller.signal.aborted) {
      controller.abort(interruptedRunMessage(reason));
      interrupted += 1;
    }
  }
  return interrupted;
}
