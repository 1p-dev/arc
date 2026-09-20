import type { CronJob } from "../types.js";

/**
 * Maximum wall-clock time for a single job execution. Acts as a safety net
 * on top of per-provider/per-agent timeouts to prevent one stuck job from
 * wedging the entire cron lane.
 */
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000; // 10 minutes

/**
 * Agent turns can legitimately run much longer than generic cron jobs.
 * Use a larger safety ceiling when no explicit timeout is set.
 */
export const AGENT_TURN_SAFETY_TIMEOUT_MS = 60 * 60_000; // 60 minutes

/**
 * The error a run reports when its timeout fires. Also the abort reason the
 * timeout puts on the run's signal, so cancellation can tell the two apart.
 */
export function timeoutErrorMessage(): string {
  return "cron: job execution timed out";
}

/**
 * True when a thrown value is THIS run's ceiling firing.
 *
 * Deliberately narrower than "was this an abort": a gateway drain, a shutdown
 * or a provider-level abort also arrives as an `AbortError`, and reporting one
 * of those to the owner as "stopped at its 600s ceiling" after twelve seconds
 * is a confident lie. The timeout race rejects with exactly this message, so
 * matching it is the honest test.
 */
export function isCronRunTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.message === timeoutErrorMessage();
}

export function resolveCronJobTimeoutMs(job: CronJob): number | undefined {
  const configuredTimeoutMs =
    job.payload.kind === "agentTurn" && typeof job.payload.timeoutSeconds === "number"
      ? Math.floor(job.payload.timeoutSeconds * 1_000)
      : undefined;
  if (configuredTimeoutMs === undefined) {
    return job.payload.kind === "agentTurn" ? AGENT_TURN_SAFETY_TIMEOUT_MS : DEFAULT_JOB_TIMEOUT_MS;
  }
  return configuredTimeoutMs <= 0 ? undefined : configuredTimeoutMs;
}
