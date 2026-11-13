import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { deriveSessionChatType } from "../sessions/session-key-utils.js";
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
 * the operator) is the operator's. A channel's sender is the operator's when
 * the check a live message from them takes finds them on that channel's owner
 * list (`isChannelOwner`), unless the job came from a group; any other
 * channel sender is a contact's. Anything else names no origin, and neither
 * does a job that records no creator.
 */
export function originOfCronCreator(
  createdBy: CronJob["createdBy"] | null | undefined,
  options: CronCreatorOptions = {},
): MessageOrigin | undefined {
  const provider = createdBy?.provider?.trim().toLowerCase();
  const senderId = createdBy?.senderId?.trim();
  if (!createdBy || !provider || !senderId) {
    return undefined;
  }
  if (provider === INTERNAL_MESSAGE_CHANNEL) {
    return senderId === OPERATOR_SENDER_ID || isChatUiClient({ id: senderId }) ? "operator" : undefined;
  }
  if (!isDeliverableMessageChannel(provider)) {
    return undefined;
  }
  // The channel's owner, by the check a live message from them takes, is the
  // operator, as their live message is; never from a group, whose job stays
  // as it was.
  const chatType = options.creatingSession ? deriveSessionChatType(options.creatingSession) : undefined;
  const fromGroup = chatType === "group" || chatType === "channel";
  return !fromGroup && options.isChannelOwner?.(createdBy) === true ? "operator" : "contact";
}

/** What reading a job's recorded creator needs beyond the record. */
export type CronCreatorOptions = {
  /** Is this channel sender on that channel's owner list (`cron/creator-owner.ts`)? */
  isChannelOwner?: (createdBy: NonNullable<CronJob["createdBy"]>) => boolean;
  /** The session that created the job, when it names one: a group's job is never the owner's. */
  creatingSession?: string;
};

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
  isChannelOwner?: CronCreatorOptions["isChannelOwner"],
): Array<{ job: CronJob; origin: MessageOrigin }> {
  const toStamp: Array<{ job: CronJob; origin: MessageOrigin }> = [];
  for (const job of jobs) {
    // A stored `null` is no origin.
    if (job.payload.origin) {
      continue;
    }
    const session = creatingSessionOf(job);
    const fromSession = session ? sourceOrigin(session) : undefined;
    const fromCreator = originOfCronCreator(job.createdBy, { isChannelOwner, creatingSession: session });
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
  isChannelOwner?: CronCreatorOptions["isChannelOwner"],
): number {
  const toStamp = cronJobsToStamp(jobs, sourceOrigin, isChannelOwner);
  for (const { job, origin } of toStamp) {
    job.payload.origin = origin;
  }
  return toStamp.length;
}
