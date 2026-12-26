/**
 * A scheduled run refused because its agent's settings could not be read (`errorKind: "agent-settings-unreadable"`).
 *
 * Nothing of the job was started, so the refusal is temporary: the job stays as it was and is tried again after a
 * backoff, for as long as the settings cannot be read. Every try asks the same check first, so the job never runs
 * before they can be. The count is kept apart from `consecutiveErrors`, so waiting never spends the retries a job
 * has for a run that failed.
 */

import type { CronJob, CronRunErrorKind } from "../types.js";

/** The wait after the 1st, 2nd and every later refusal in a row. One try is one small database read. */
const SETTINGS_RETRY_BACKOFF_MS = [30_000, 60_000, 5 * 60_000] as const;

export function isSettingsRefusal(run: { errorKind?: CronRunErrorKind }): boolean {
  return run.errorKind === "agent-settings-unreadable";
}

/** Refusals in a row, up to and including the job's last result. */
export function settingsRefusalCount(job: CronJob): number {
  return job.state.settingsUnreadableCount ?? 0;
}

/**
 * When a refused job is tried next, or undefined for one that is switched off, which only a person runs.
 * `keepPlannedRun` is a refused "Run now": it leaves a later run, a retry included, at the time it already had.
 */
export function nextTryAfterSettingsRefusal(
  job: CronJob,
  params: { endedAt: number; keepPlannedRun: boolean },
): number | undefined {
  if (!job.enabled) {
    return undefined;
  }
  const planned = job.state.nextRunAtMs;
  if (params.keepPlannedRun && typeof planned === "number" && planned > params.endedAt) {
    return planned;
  }
  const step = Math.min(Math.max(settingsRefusalCount(job), 1), SETTINGS_RETRY_BACKOFF_MS.length) - 1;
  return params.endedAt + SETTINGS_RETRY_BACKOFF_MS[step];
}
