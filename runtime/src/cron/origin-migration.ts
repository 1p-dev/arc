import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { deriveSessionChatType } from "../sessions/session-key-utils.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient, isDeliverableMessageChannel } from "../utils/message-channel.js";
import type { CronJob } from "./types.js";

/**
 * The session that created a job, as the job records it: the one it names,
 * else the chat its callback goes to. The origin its runs act as is read from
 * it (`cronJobOrigin`), and so is the maker a harness rule asks about
 * (`agents/harness-permissions/scheduled.ts`).
 */
export function cronJobCreatingSession(job: Pick<CronJob, "sessionKey" | "sessionTarget">): string | undefined {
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
 * Channels whose live inbound may carry a sender it could not verify
 * (`SenderIdentityUnverified`, set by the email channel's dispatch): a live
 * message from such a sender matches no owner, and a job's recorded creator
 * does not say whether it was verified, so a job from one is never the owner's.
 */
const UNVERIFIED_SENDER_CHANNELS: ReadonlySet<string> = new Set(["email"]);

/** What reading a job's recorded creator needs beyond the record. */
export type CronCreatorOptions = {
  /**
   * Is this channel sender on that channel's owner list (`cron/creator-owner.ts`)?
   * Absent where the channel plugins are not loaded yet (a boot migration):
   * the question is then left for the run, which asks it with them loaded.
   */
  isChannelOwner?: (createdBy: NonNullable<CronJob["createdBy"]>) => boolean;
  /** The session that created the job, when it names one: a group's job is never the owner's. */
  creatingSession?: string;
};

/** A creator's answer: an origin, or none; undecided for a channel sender with no owner check to ask. */
type CreatorAnswer = { decided: true; origin?: MessageOrigin } | { decided: false };

function creatorAnswer(createdBy: CronJob["createdBy"] | null | undefined, options: CronCreatorOptions): CreatorAnswer {
  const provider = createdBy?.provider?.trim().toLowerCase();
  const senderId = createdBy?.senderId?.trim();
  if (!createdBy || !provider || !senderId) {
    return { decided: true };
  }
  if (provider === INTERNAL_MESSAGE_CHANNEL) {
    return {
      decided: true,
      origin: senderId === OPERATOR_SENDER_ID || isChatUiClient({ id: senderId }) ? "operator" : undefined,
    };
  }
  // A job from a channel that may not have verified its sender stays a contact's.
  if (UNVERIFIED_SENDER_CHANNELS.has(provider)) {
    return { decided: true, origin: "contact" };
  }
  if (!isDeliverableMessageChannel(provider)) {
    // A channel a plugin adds is not known until the plugins load, so without
    // them (no owner check either) the run decides.
    return options.isChannelOwner ? { decided: true } : { decided: false };
  }
  // A group's job stays a contact's; the channel's owner, by the check a live
  // message from them takes, is the operator, as their live message is.
  const chatType = options.creatingSession ? deriveSessionChatType(options.creatingSession) : undefined;
  if (chatType === "group" || chatType === "channel") {
    return { decided: true, origin: "contact" };
  }
  if (!options.isChannelOwner) {
    return { decided: false };
  }
  return { decided: true, origin: options.isChannelOwner(createdBy) ? "operator" : "contact" };
}

/**
 * Pure. The origin a job's recorded creator names (`createdBy`, which only
 * the runtime writes: `cron.add` stamps a dashboard connection's own identity
 * and refuses any other connection's, and the cron tool replaces whatever the
 * job names with the identity of the turn making the call). The operator's own
 * surface (the dashboard, as a chat UI connection or a turn whose sender is
 * the operator) is the operator's. A channel's sender is the operator's when
 * the check a live message from them takes finds them on that channel's owner
 * list (`isChannelOwner`), unless the job came from a group or the channel may
 * not have verified its sender; any other channel sender, and any creator
 * outside the operator's own surface with no check to ask, is a contact's.
 * Anything else names no origin, and neither does a job that records no
 * creator.
 */
export function originOfCronCreator(
  createdBy: CronJob["createdBy"] | null | undefined,
  options: CronCreatorOptions = {},
): MessageOrigin | undefined {
  const answer = creatorAnswer(createdBy, options);
  return answer.decided ? answer.origin : "contact";
}

/**
 * The origin a job's runs act as, where the job carries no stamp: the one its
 * creating session shows (`sourceOrigin`) and the one its recorded creator
 * names, the more outside of the two when both show one. Undecided for a
 * channel creator when no owner check is given (`isChannelOwner`), so a boot
 * migration, which runs before the channel plugins load, leaves the job for
 * the run instead of answering without them. The run and every migration ask
 * this one function.
 */
export function cronJobOrigin(
  job: CronJob,
  options: {
    sourceOrigin: (sessionKey: string) => MessageOrigin | undefined;
    isChannelOwner?: CronCreatorOptions["isChannelOwner"];
  },
): { decided: true; origin?: MessageOrigin } | { decided: false } {
  const session = cronJobCreatingSession(job);
  const creator = creatorAnswer(job.createdBy, { isChannelOwner: options.isChannelOwner, creatingSession: session });
  if (!creator.decided) {
    return { decided: false };
  }
  const fromSession = session ? options.sourceOrigin(session) : undefined;
  const fromCreator = creator.origin;
  // Both known: the more outside of the two, so neither can widen the other.
  return {
    decided: true,
    origin: fromSession && fromCreator ? moreOutsideOrigin(fromSession, fromCreator) : (fromSession ?? fromCreator),
  };
}

/**
 * The jobs an older build created before a scheduled job carried an origin
 * (`sessions/message-origin.ts`), each with the origin it takes
 * (`cronJobOrigin`). Every payload kind carries one: an isolated run
 * (`agentTurn`), a timer's callback (`sessionInput`) and a job that wakes the
 * main session (`systemEvent`). A job with no origin to take is not one of
 * them: it stays without one, outside on each turn it starts, and nothing is
 * recorded from it. A job whose creator is a channel sender is not either:
 * the owner check needs the channel plugins, so its run decides. A job that
 * has an origin is left as it is.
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
    const answer = cronJobOrigin(job, { sourceOrigin });
    if (answer.decided && answer.origin) {
      toStamp.push({ job, origin: answer.origin });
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
