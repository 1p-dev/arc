import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient, isDeliverableMessageChannel } from "../utils/message-channel.js";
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

/** The sender a dashboard turn of the operator's carries. */
const OPERATOR_SENDER_ID = "operator";

/**
 * Pure. The origin a job's recorded creator names (`createdBy`, which only
 * the runtime writes: `cron.add` stamps a dashboard connection's own identity
 * and refuses any other connection's, and the cron tool replaces whatever the
 * job names with the identity of the turn making the call). The operator's own
 * surface (the dashboard, as a chat UI connection or a turn whose sender is
 * the operator) is the operator's; a channel's sender is a contact's; anything
 * else names no origin. None when the job records no creator.
 */
export function originOfCronCreator(createdBy: CronJob["createdBy"] | null | undefined): MessageOrigin | undefined {
  const provider = createdBy?.provider?.trim().toLowerCase();
  const senderId = createdBy?.senderId?.trim();
  if (!provider || !senderId) {
    return undefined;
  }
  if (provider === INTERNAL_MESSAGE_CHANNEL) {
    return senderId === OPERATOR_SENDER_ID || isChatUiClient({ id: senderId }) ? "operator" : undefined;
  }
  return isDeliverableMessageChannel(provider) ? "contact" : undefined;
}

/**
 * Pure. The jobs an older build created before a scheduled job carried an
 * origin (`sessions/message-origin.ts`), each with the origin it takes. Every
 * payload kind carries one: an isolated run (`agentTurn`), a timer's callback
 * (`sessionInput`) and a job that wakes the main session (`systemEvent`). The
 * origin is the one the creating session shows (`sourceOrigin`) and the one
 * its recorded creator names (`originOfCronCreator`), the more outside of the
 * two when both show one. A job with neither is not one of them: it stays
 * without one, outside on each turn it starts, and nothing is recorded from
 * it. A job that has an origin is left as it is.
 */
export function cronJobsToStamp(
  jobs: readonly CronJob[],
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined,
): Array<{ job: CronJob; origin: MessageOrigin }> {
  const toStamp: Array<{ job: CronJob; origin: MessageOrigin }> = [];
  for (const job of jobs) {
    // A stored `null` is no origin.
    if (job.payload.origin) {
      continue;
    }
    const session = creatingSessionOf(job);
    const fromSession = session ? sourceOrigin(session) : undefined;
    const fromCreator = originOfCronCreator(job.createdBy);
    // Both known: the more outside of the two, so neither can widen the other.
    const origin =
      fromSession && fromCreator ? moreOutsideOrigin(fromSession, fromCreator) : (fromSession ?? fromCreator);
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
