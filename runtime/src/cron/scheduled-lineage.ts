/**
 * The scheduled jobs a job's turns descend from: the job itself, then the jobs
 * the turn that made it descends from (`parentJobs`). A job's run, a timer's
 * callback and a main job's wake each start with them
 * (`sessions/turn-scheduled-jobs.ts`), so a job a scheduled turn made is judged
 * by that turn's jobs as well as its own (the review of lane G,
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
  normalizeScheduledJobMakerStamp,
  normalizeScheduledJobs,
  normalizeScheduledJobsCarrier,
  type ScheduledJobMakers,
  type ScheduledJobMakerStamp,
  type ScheduledJobsCarrier,
  type ScheduledJobsStamp,
  scheduledJobsOverflowed,
  scheduledJobsStamp,
} from "../sessions/turn-scheduled-jobs.js";
import type { CronJob } from "./types.js";

const ALLOWED_MAKER_STAMP_KEYS = new Set(["writtenBy", "makerSessionKey", "timer"]);

const sameMakerStamp = (a: ScheduledJobMakerStamp, b: ScheduledJobMakerStamp): boolean =>
  a.writtenBy === b.writtenBy && a.makerSessionKey === b.makerSessionKey && a.timer === b.timer;

const stampNamesMaker = (stamp: ScheduledJobMakerStamp): boolean =>
  stamp.writtenBy === "operator" || Boolean(stamp.makerSessionKey);

function isStrictMakerStampRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!ALLOWED_MAKER_STAMP_KEYS.has(key)) {
      return false;
    }
    if (entry === undefined) {
      continue;
    }
    if (key === "writtenBy" && entry !== "operator") {
      return false;
    }
    if (key === "makerSessionKey" && (typeof entry !== "string" || entry.length === 0 || entry.trim() !== entry)) {
      return false;
    }
    if (key === "timer" && entry !== true) {
      return false;
    }
  }
  return true;
}

/**
 * Pure. True only when a firing timer has a named maker and a clean, non-overflowed
 * `parentJobs` list where every stored parent carries the exact same maker stamp as
 * the firing timer itself. Anything overflowed, unstamped, disputed, empty-stamped,
 * malformed, or mixed returns false and stays uncollapsed.
 */
function canCollapseHomogeneousTimerParents(
  job: Pick<CronJob, "id" | "parentJobs" | "parentJobMakers" | "writtenBy" | "makerSessionKey" | "payload">,
  ownStamp: ScheduledJobMakerStamp,
): boolean {
  const jobId = typeof job.id === "string" ? job.id : "";
  if (!jobId || jobId.trim() !== jobId) {
    return false;
  }
  if (ownStamp.timer !== true || !stampNamesMaker(ownStamp)) {
    return false;
  }
  if (!Array.isArray(job.parentJobs) || job.parentJobs.length === 0 || scheduledJobsOverflowed(job.parentJobs)) {
    return false;
  }
  if (!job.parentJobMakers || typeof job.parentJobMakers !== "object" || Array.isArray(job.parentJobMakers)) {
    return false;
  }
  const jobIdLower = jobId.toLowerCase();
  const seenParentLower = new Set<string>();
  for (const rawParent of job.parentJobs) {
    if (typeof rawParent !== "string" || rawParent.length === 0 || rawParent.trim() !== rawParent) {
      return false;
    }
    const lower = rawParent.toLowerCase();
    if (lower === jobIdLower || seenParentLower.has(lower)) {
      return false;
    }
    seenParentLower.add(lower);
  }
  const seenMakerLower = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(job.parentJobMakers)) {
    if (rawKey.length === 0 || rawKey.trim() !== rawKey) {
      return false;
    }
    const lower = rawKey.toLowerCase();
    if (!seenParentLower.has(lower) || seenMakerLower.has(lower)) {
      return false;
    }
    seenMakerLower.add(lower);
    if (!isStrictMakerStampRecord(rawValue)) {
      return false;
    }
    const stamp = normalizeScheduledJobMakerStamp(rawValue);
    if (!stamp || !sameMakerStamp(stamp, ownStamp)) {
      return false;
    }
  }
  for (const parentId of job.parentJobs) {
    if (!Object.hasOwn(job.parentJobMakers, parentId)) {
      return false;
    }
  }
  return true;
}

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

const singleMakerMap = (jobId: string, stamp: ScheduledJobMakerStamp): ScheduledJobMakers =>
  Object.fromEntries([[jobId, stamp] as const]);

/** Pure. The jobs a job's run, callback or wake carries: its own id and stamp first, then its parents'. */
export function scheduledJobsOfRun(
  job: Pick<CronJob, "id" | "parentJobs" | "parentJobMakers" | "writtenBy" | "makerSessionKey" | "payload">,
): Required<Pick<ScheduledJobsStamp, "scheduledJobs">> & ScheduledJobsStamp {
  const ownStamp = scheduledJobMakerStampOfJob(job);
  if (canCollapseHomogeneousTimerParents(job, ownStamp)) {
    return {
      scheduledJobs: [job.id],
      // Own field so an id such as `__proto__` stays an id.
      scheduledJobMakers: singleMakerMap(job.id, ownStamp),
    };
  }
  const lineage = scheduledJobsStamp({
    scheduledJobs: mergeScheduledJobs([job.id], job.parentJobs),
    // The job's own stamp, then its parents' as stored: an own field, so an id such as `__proto__` stays an id.
    scheduledJobMakers: Object.fromEntries([
      ...Object.entries(job.parentJobMakers ?? {}).filter(([id]) => id !== job.id),
      [job.id, ownStamp],
    ]),
  });
  return { ...lineage, scheduledJobs: lineage.scheduledJobs ?? [job.id] };
}

/**
 * Pure. The `parentJobs` and `scheduledJobMakers` payload written onto a firing
 * timer's callback entry: omits `parentJobs` only when a clean, non-overflowed
 * homogeneous timer chain collapsed into `job.id`; otherwise preserves `job.parentJobs`
 * verbatim so overflowed, unstamped, disputed, malformed, and mixed lineages stay unchanged.
 */
export function timerCallbackLineageOfRun(
  job: Pick<CronJob, "id" | "parentJobs" | "parentJobMakers" | "writtenBy" | "makerSessionKey" | "payload">,
): { parentJobs?: string[]; scheduledJobMakers?: ScheduledJobMakers } {
  const ownStamp = scheduledJobMakerStampOfJob(job);
  if (canCollapseHomogeneousTimerParents(job, ownStamp)) {
    return {
      scheduledJobMakers: singleMakerMap(job.id, ownStamp),
    };
  }
  const lineage = scheduledJobsOfRun(job);
  return {
    ...(job.parentJobs?.length ? { parentJobs: [...job.parentJobs] } : {}),
    ...(lineage.scheduledJobMakers ? { scheduledJobMakers: lineage.scheduledJobMakers } : {}),
  };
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
