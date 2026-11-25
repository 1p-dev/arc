/**
 * The scheduled jobs a job's turns descend from: the job itself, then the jobs
 * the turn that made it descends from (`parentJobs`). A job's run, a timer's
 * callback and a main job's wake each start with them
 * (`sessions/turn-scheduled-jobs.ts`), so a job a scheduled turn made is judged
 * by that turn's jobs as well as its own (the review of lane G, eddd3a0a5b,
 * G2: a timer set in a worker's job's turn fired as if made fresh).
 *
 * Each goes with its maker stamp: the job's own, taken from the job here as it
 * fires, where it is still known, and its parents', as the turn that made it
 * carried them (`parentJobMakers`). The harness rule then never needs the
 * stored job, which a one-shot timer no longer is once it has fired (Frank,
 * 23 Nov 2026: "the timer ofc should carry the owner mark right?").
 *
 * `parentJobs` and `parentJobMakers` are the runtime's stamps, as
 * `makerSessionKey` is: the `cron` and `timer` tools write the creating turn's
 * jobs, `cron.add` and `cron.update` take them only from the runtime's own
 * backend connection, no patch on the wire names them, and a backup restore
 * drops them.
 */

import {
  mergeScheduledJobs,
  normalizeScheduledJobs,
  normalizeScheduledJobsCarrier,
  type ScheduledJobMakers,
  type ScheduledJobMakerStamp,
  type ScheduledJobsCarrier,
  type ScheduledJobsStamp,
  scheduledJobsStamp,
} from "../sessions/turn-scheduled-jobs.js";
import type { CronJob } from "./types.js";

/**
 * Pure. What the job records of its maker, copied as it fires: who wrote its
 * words, the session that made it, and whether it is a timer. Never read here
 * for what it allows; the harness rule does that (`scheduledJobMaker`).
 */
export function scheduledJobMakerStampOfJob(
  job: Pick<CronJob, "writtenBy" | "makerSessionKey" | "payload">,
): ScheduledJobMakerStamp {
  const makerSessionKey = job.makerSessionKey?.trim();
  return {
    ...(job.writtenBy === "operator" ? { writtenBy: "operator" as const } : {}),
    ...(makerSessionKey ? { makerSessionKey } : {}),
    ...(job.payload.kind === "sessionInput" ? { timer: true as const } : {}),
  };
}

/** Pure. The jobs a job's run, callback or wake carries: its own id and stamp first, then its parents'. */
export function scheduledJobsOfRun(
  job: Pick<CronJob, "id" | "parentJobs" | "parentJobMakers" | "writtenBy" | "makerSessionKey" | "payload">,
): Required<Pick<ScheduledJobsStamp, "scheduledJobs">> & ScheduledJobsStamp {
  const lineage = scheduledJobsStamp({
    scheduledJobs: mergeScheduledJobs([job.id], job.parentJobs),
    // The job's own stamp, then its parents' as stored: an own field, so an id such as `__proto__` stays an id.
    scheduledJobMakers: Object.fromEntries([
      ...Object.entries(job.parentJobMakers ?? {}).filter(([id]) => id !== job.id),
      [job.id, scheduledJobMakerStampOfJob(job)],
    ]),
  });
  return { ...lineage, scheduledJobs: lineage.scheduledJobs ?? [job.id] };
}

/** Pure. A stored or stated `parentJobs` value, cleaned, or undefined for none. */
export function normalizeParentJobs(value: unknown): string[] | undefined {
  return normalizeScheduledJobs(value);
}

/**
 * Pure. The lineage a job made in a turn takes from it: the jobs the turn
 * descends from, with their stamps, as `cron.add` and `cron.update` take them
 * from the runtime's own tools. Empty for a turn that descends from none.
 */
export function parentLineageOf(turn: ScheduledJobsCarrier): {
  parentJobs?: string[];
  parentJobMakers?: ScheduledJobMakers;
} {
  // Never the jobs the turn only received in a message another session sent: a timer or job set in that turn would
  // carry them on at every callback, the spread A-1125-28 stopped (the review of #282, P2). `scheduledJobsStamp`
  // leaves them out.
  const own = scheduledJobsStamp(turn);
  return normalizeParentLineage(own.scheduledJobs, own.scheduledJobMakers);
}

/**
 * Pure. A job's lineage as stored or stated: its parents and their stamps,
 * cleaned, a stamp kept only for a parent it lists. Empty for none.
 */
export function normalizeParentLineage(
  parentJobs: unknown,
  parentJobMakers: unknown,
): { parentJobs?: string[]; parentJobMakers?: ScheduledJobMakers } {
  const lineage = normalizeScheduledJobsCarrier({ scheduledJobs: parentJobs, scheduledJobMakers: parentJobMakers });
  return {
    ...(lineage.scheduledJobs ? { parentJobs: lineage.scheduledJobs } : {}),
    ...(lineage.scheduledJobMakers ? { parentJobMakers: lineage.scheduledJobMakers } : {}),
  };
}
