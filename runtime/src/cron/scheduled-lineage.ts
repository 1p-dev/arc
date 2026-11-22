/**
 * The scheduled jobs a job's turns descend from: the job itself, then the jobs
 * the turn that made it descends from (`parentJobs`). A job's run, a timer's
 * callback and a main job's wake each start with them
 * (`sessions/turn-scheduled-jobs.ts`), so a job a scheduled turn made is judged
 * by that turn's jobs as well as its own (the review of lane G, eddd3a0a5b, G2:
 * a timer set in a worker's job's turn fired as if made fresh).
 *
 * `parentJobs` is the runtime's stamp, as `makerSessionKey` is: the `cron` and
 * `timer` tools write the creating turn's jobs, `cron.add` and `cron.update`
 * take it only from the runtime's own backend connection, no patch on the wire
 * names it, and a backup restore drops it.
 */

import { mergeScheduledJobs, normalizeScheduledJobs } from "../sessions/turn-scheduled-jobs.js";
import type { CronJob } from "./types.js";

/** Pure. The jobs a job's run, callback or wake carries: its own id first, then its parents. */
export function scheduledJobsOfRun(job: Pick<CronJob, "id" | "parentJobs">): { scheduledJobs: string[] } {
  return { scheduledJobs: mergeScheduledJobs([job.id], job.parentJobs) ?? [job.id] };
}

/** Pure. A stored or stated `parentJobs` value, cleaned, or undefined for none. */
export function normalizeParentJobs(value: unknown): string[] | undefined {
  return normalizeScheduledJobs(value);
}
