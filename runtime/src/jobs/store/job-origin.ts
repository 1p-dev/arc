import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { isMessageOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import { originFromLegacyDeviceDenial } from "../../sessions/session-origin.js";
import type { ScheduledJobsStamp } from "../../sessions/turn-scheduled-jobs.js";
import { getJobIdForSession } from "./jobs.js";
import { scheduledJobsOfJobRow } from "./rows.js";

/**
 * The origin of the job a coordinator or worker session works for, if any
 * (`sessions/message-origin.ts`).
 *
 * A job carries the origin of the turn that created it (`Job.origin`), and when
 * that is outside its sessions are judged by it whoever runs the job later.
 * The session's job is the registry's answer (`getJobIdForSession`), so a
 * resumed session stays covered. A device denial an older build wrote on the
 * job reads as the outside origin it stood for.
 *
 * A session no job owns, or a job with neither, has none. A store that throws
 * is left to throw, so the caller can refuse rather than guess.
 */
export function readJobOriginForSession(sessionKey: string): MessageOrigin | undefined {
  const jobId = getJobIdForSession(sessionKey);
  return jobId ? readJobOrigin(jobId) : undefined;
}

/** The origin a job records (`Job.origin`, else an older build's device denial), by its id; none for neither. */
export function readJobOrigin(jobId: string): MessageOrigin | undefined {
  const row = getOrchestrationDb().prepare("SELECT origin, operatorDeviceDenial FROM jobs WHERE id = ?").get(jobId) as
    | { origin?: string | null; operatorDeviceDenial?: string | null }
    | undefined;
  if (isMessageOrigin(row?.origin)) {
    return row.origin;
  }
  const legacy = row?.operatorDeviceDenial?.trim();
  return legacy ? originFromLegacyDeviceDenial(legacy) : undefined;
}

/**
 * The scheduled jobs the turn that created the job a coordinator or worker
 * session works for descends from (`Job.scheduledJobs`), with their maker
 * stamps (`Job.scheduledJobMakers`), if any. Every turn of the job's sessions
 * carries them, so a job a scheduled turn created, re-run later, still gives
 * a coding harness work only on its jobs' makers' standing
 * (`agents/harness-permissions/scheduled.ts`; the review of lane G,
 * eddd3a0a5b). Found as the origin is; a store that throws, or a list that
 * will not parse, is left to throw.
 */
export function readJobScheduledJobsForSession(sessionKey: string): ScheduledJobsStamp {
  const jobId = getJobIdForSession(sessionKey);
  return jobId ? readJobScheduledJobs(jobId) : {};
}

/** The scheduled jobs a job records with their maker stamps (`Job.scheduledJobs`), by its id. */
export function readJobScheduledJobs(jobId: string): ScheduledJobsStamp {
  const row = getOrchestrationDb()
    .prepare("SELECT scheduledJobs, scheduledJobMakers FROM jobs WHERE id = ?")
    .get(jobId) as { scheduledJobs?: string | null; scheduledJobMakers?: string | null } | undefined;
  return scheduledJobsOfJobRow(row ?? {});
}
