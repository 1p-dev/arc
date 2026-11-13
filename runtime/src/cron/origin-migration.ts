import type { MessageOrigin } from "../sessions/message-origin.js";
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

/**
 * Pure. The jobs an older build created before a scheduled job carried an
 * origin (`sessions/message-origin.ts`) and whose creating session shows one
 * (`sourceOrigin`): a timer's callback (`sessionInput`) and a job that wakes
 * the main session (`systemEvent`), each with the origin it takes. A job whose
 * session shows none is not one of them: it stays without one, outside on
 * each turn it starts, and nothing is recorded from it.
 */
export function cronJobsToStamp(
  jobs: readonly CronJob[],
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined,
): Array<{ job: CronJob; origin: MessageOrigin }> {
  const toStamp: Array<{ job: CronJob; origin: MessageOrigin }> = [];
  for (const job of jobs) {
    const payload = job.payload;
    if ((payload.kind !== "sessionInput" && payload.kind !== "systemEvent") || payload.origin !== undefined) {
      continue;
    }
    const session = creatingSessionOf(job);
    const origin = session ? sourceOrigin(session) : undefined;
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
    if (job.payload.kind === "sessionInput" || job.payload.kind === "systemEvent") {
      job.payload.origin = origin;
    }
  }
  return toStamp.length;
}
