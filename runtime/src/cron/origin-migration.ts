import type { MessageOrigin } from "../sessions/message-origin.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import type { CronJob } from "./types.js";

/** The session that created a job: the one it names, else the chat its callback goes to. */
function creatingSessionOf(job: CronJob): string | undefined {
  const named = job.sessionKey?.trim();
  if (named) {
    return named;
  }
  return job.sessionTarget.startsWith("session:")
    ? job.sessionTarget.slice("session:".length).trim() || undefined
    : undefined;
}

/** A job the dashboard's own scheduler made (`cron.add` stamps that connection's identity as its owner). */
function madeInTheScheduler(job: CronJob): boolean {
  return job.createdBy?.provider === INTERNAL_MESSAGE_CHANNEL;
}

/**
 * Pure. The jobs an older build created before a scheduled job carried an
 * origin (`sessions/message-origin.ts`), each with the origin it takes. Every
 * payload kind carries one: an isolated run (`agentTurn`), a timer's callback
 * (`sessionInput`) and a job that wakes the main session (`systemEvent`). The
 * origin is the one the creating session shows (`sourceOrigin`), and the
 * operator's for a job the dashboard's own scheduler made with no session of
 * its own. A job with neither is not one of them: it stays without one,
 * outside on each turn it starts, and nothing is recorded from it. A job
 * that has an origin is left as it is.
 */
export function cronJobsToStamp(
  jobs: readonly CronJob[],
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined,
): Array<{ job: CronJob; origin: MessageOrigin }> {
  const toStamp: Array<{ job: CronJob; origin: MessageOrigin }> = [];
  for (const job of jobs) {
    if (job.payload.origin !== undefined) {
      continue;
    }
    const session = creatingSessionOf(job);
    const origin = session ? sourceOrigin(session) : madeInTheScheduler(job) ? "operator" : undefined;
    if (origin) {
      toStamp.push({ job, origin });
    }
  }
  return toStamp;
}

/** Stamp each job `cronJobsToStamp` names with its creator's origin. Returns how many changed. */
export function stampCronJobOrigins(
  jobs: readonly CronJob[],
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined,
): number {
  const toStamp = cronJobsToStamp(jobs, sourceOrigin);
  for (const { job, origin } of toStamp) {
    job.payload.origin = origin;
  }
  return toStamp.length;
}
