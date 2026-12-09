import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { deriveSessionChatType, isA2aSessionKeyShape } from "../sessions/session-key-utils.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient, isDeliverableMessageChannel } from "../utils/message-channel.js";
import type { CronJob } from "./types.js";
import { CRON_JOB_WRITTEN_BY_OPERATOR } from "./written-by.js";

/**
 * The session a job names: its `sessionKey`, else the chat its callback goes
 * to. The origin its runs act as, when it carries none, is read from it as it
 * always was. A model may name it, so it is never the job's maker
 * (`agents/harness-permissions/job-maker.ts`).
 */
function cronJobNamedSession(job: Pick<CronJob, "sessionKey" | "sessionTarget">): string | undefined {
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
    // them (no owner check either) the run decides. When an owner check IS given,
    // judge it like any external channel so an unknown plugin channel never
    // resolves as `{ decided: true, origin: undefined }`.
    if (!options.isChannelOwner) {
      return { decided: false };
    }
    const chatType = options.creatingSession ? deriveSessionChatType(options.creatingSession) : undefined;
    if (chatType === "group" || chatType === "channel") {
      return { decided: true, origin: "contact" };
    }
    return { decided: true, origin: options.isChannelOwner(createdBy) ? "operator" : "contact" };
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

export type CronJobOriginOptions = {
  sourceOrigin: (sessionKey: string) => MessageOrigin | undefined;
  isChannelOwner?: CronCreatorOptions["isChannelOwner"];
  /**
   * Whether a recorded `makerSessionKey` with no row origin is an inside session
   * (local, non-shared, non-hosted, non-sandboxed). When provided, a `makerSessionKey`
   * whose row has no origin resolves to `"operator"` when true and `"contact"` when false.
   */
  makerSessionIsInside?: (sessionKey: string) => boolean;
  /**
   * Whether an unrecorded `makerSessionKey` in `parentJobMakers` belongs to the operator's own
   * dashboard webchat (`isUnrecordedOperatorDashboardSession`). Such a parent is treated as neutral
   * (`undefined`) instead of `"cron"` so a chained timer/cron job stamped `payload.origin: "operator"`
   * keeps its operator stamp without widening unstamped jobs (S3).
   */
  isOperatorDashboardSession?: (sessionKey: string) => boolean;
};

function originOfMakerSessionKey(
  makerSessionKey: string | undefined,
  options: CronJobOriginOptions,
): MessageOrigin | undefined {
  const key = makerSessionKey?.trim();
  if (!key) {
    return undefined;
  }
  const recorded = options.sourceOrigin(key);
  if (recorded !== undefined) {
    return recorded;
  }
  if (options.makerSessionIsInside) {
    return options.makerSessionIsInside(key) ? "operator" : "contact";
  }
  if (isA2aSessionKeyShape(key)) {
    return "remote";
  }
  const chatType = deriveSessionChatType(key);
  if (chatType === "group" || chatType === "channel") {
    return "group";
  }
  return undefined;
}

function originOfParentJobMakers(
  parentJobMakers: CronJob["parentJobMakers"],
  options: CronJobOriginOptions,
): MessageOrigin | undefined {
  if (!parentJobMakers) {
    return undefined;
  }
  let narrowed: MessageOrigin | undefined;
  for (const stamp of Object.values(parentJobMakers)) {
    let parentOrigin: MessageOrigin | undefined;
    if (stamp?.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR) {
      parentOrigin = "operator";
    } else if (stamp?.makerSessionKey?.trim()) {
      const resolved = originOfMakerSessionKey(stamp.makerSessionKey, options);
      if (resolved !== undefined) {
        parentOrigin = resolved;
      } else if (!options.isOperatorDashboardSession?.(stamp.makerSessionKey)) {
        parentOrigin = "cron";
      }
    } else {
      parentOrigin = "cron";
    }
    if (parentOrigin !== undefined) {
      narrowed = narrowed ? moreOutsideOrigin(narrowed, parentOrigin) : parentOrigin;
    }
  }
  return narrowed;
}

/**
 * The origin a job's runs act as, where the job carries no stamp: the most outside of
 * its recorded `writtenBy`, `makerSessionKey`, creating session (`sourceOrigin`),
 * recorded creator (`createdBy`), and `parentJobMakers`. Undecided for a channel creator
 * when no owner check is given (`isChannelOwner`), so a boot migration, which runs before
 * the channel plugins load, leaves the job for the run instead of answering without them.
 * The run and every migration ask this one function.
 */
export function cronJobOrigin(
  job: CronJob,
  options: CronJobOriginOptions,
): { decided: true; origin?: MessageOrigin } | { decided: false } {
  const session = cronJobNamedSession(job);
  const creator = creatorAnswer(job.createdBy, {
    isChannelOwner: options.isChannelOwner,
    creatingSession: session,
  });
  if (!creator.decided) {
    return { decided: false };
  }
  const fromSession = session ? options.sourceOrigin(session) : undefined;
  const fromCreator = creator.origin;
  const fromWrittenBy: MessageOrigin | undefined =
    job.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR ? "operator" : undefined;
  const fromMakerSession = originOfMakerSessionKey(job.makerSessionKey, options);
  const fromParents = originOfParentJobMakers(job.parentJobMakers, options);
  const signals = [fromWrittenBy, fromMakerSession, fromSession, fromCreator, fromParents].filter(
    (value): value is MessageOrigin => value !== undefined,
  );
  // Every known signal combined via moreOutsideOrigin, so no signal can widen an outside maker.
  let origin: MessageOrigin | undefined;
  for (const signal of signals) {
    origin = origin === undefined ? signal : moreOutsideOrigin(origin, signal);
  }
  return { decided: true, origin };
}

export type CronUpgradeClassification =
  | { action: "already-operator" }
  | { action: "promote" }
  | { action: "channel-creator-skipped" }
  | { action: "missing-payload" }
  | {
      action: "outside-maker";
      origin?: MessageOrigin;
      reason: "payload.origin" | "maker" | "undecided-creator";
    };

function hasExternalChannelCreator(createdBy: CronJob["createdBy"] | null | undefined): boolean {
  const provider = createdBy?.provider?.trim().toLowerCase();
  const senderId = createdBy?.senderId?.trim();
  if (!provider || !senderId) {
    return false;
  }
  return provider !== INTERNAL_MESSAGE_CHANNEL;
}

/**
 * Pure. Classify one existing cron job (isolated `agentTurn`, `sessionInput` timer, or
 * `systemEvent` job) for the one-time upgrade migration (Design Gate item 14):
 * - missing/malformed payload -> untouched (`missing-payload`);
 * - already `payload.origin === "operator"` -> untouched (`already-operator`);
 * - recorded outside `payload.origin` -> untouched and counted (`outside-maker`);
 * - created by an external channel (`createdBy.provider !== "webchat"`) -> skipped and left unstamped
 *   so runtime resolves owner vs contact with channel plugins loaded (`channel-creator-skipped`, B2 ruling);
 * - recorded outside maker -> untouched and counted (`outside-maker`);
 * - operator maker or no maker recorded -> promote by setting `payload.origin = "operator"` only (`promote`).
 */
export function classifyCronJobForOwnerUpgrade(job: CronJob, options: CronJobOriginOptions): CronUpgradeClassification {
  if (!job?.payload || typeof job.payload !== "object") {
    return { action: "missing-payload" };
  }
  const existing = job.payload.origin;
  if (existing === "operator") {
    return { action: "already-operator" };
  }
  if (existing !== undefined && existing !== null) {
    return { action: "outside-maker", origin: existing, reason: "payload.origin" };
  }
  if (hasExternalChannelCreator(job.createdBy)) {
    return { action: "channel-creator-skipped" };
  }
  const answer = cronJobOrigin(job, options);
  if (!answer.decided) {
    return { action: "outside-maker", reason: "undecided-creator" };
  }
  if (answer.origin !== undefined && answer.origin !== "operator") {
    return { action: "outside-maker", origin: answer.origin, reason: "maker" };
  }
  return { action: "promote" };
}

export type CronOwnerUpgradeSummary = {
  total: number;
  promoted: number;
  alreadyOperator: number;
  outsideMaker: number;
  /** Jobs with an external channel `createdBy` left unstamped for runtime owner-list evaluation. */
  channelCreatorSkipped: number;
  /** Malformed jobs missing a payload object (left untouched). */
  missingPayload: number;
};

/** Read-only dry-run count for the one-time cron owner-origin upgrade migration (Design Gate item 14). */
export function countCronJobsForOwnerUpgrade(
  jobs: readonly CronJob[],
  options: CronJobOriginOptions,
): CronOwnerUpgradeSummary {
  let promoted = 0;
  let alreadyOperator = 0;
  let outsideMaker = 0;
  let channelCreatorSkipped = 0;
  let missingPayload = 0;
  for (const job of jobs) {
    const verdict = classifyCronJobForOwnerUpgrade(job, options);
    if (verdict.action === "promote") {
      promoted += 1;
    } else if (verdict.action === "already-operator") {
      alreadyOperator += 1;
    } else if (verdict.action === "channel-creator-skipped") {
      channelCreatorSkipped += 1;
    } else if (verdict.action === "missing-payload") {
      missingPayload += 1;
    } else {
      outsideMaker += 1;
    }
  }
  return { total: jobs.length, promoted, alreadyOperator, outsideMaker, channelCreatorSkipped, missingPayload };
}

/**
 * Apply the one-time cron owner-origin upgrade in place: ONLY sets `job.payload.origin = "operator"`
 * on jobs classified `"promote"`, leaving every other field, channel-created jobs, and outside-maker jobs untouched.
 */
export function applyCronJobsOwnerUpgrade(
  jobs: readonly CronJob[],
  options: CronJobOriginOptions,
): CronOwnerUpgradeSummary {
  let promoted = 0;
  let alreadyOperator = 0;
  let outsideMaker = 0;
  let channelCreatorSkipped = 0;
  let missingPayload = 0;
  for (const job of jobs) {
    const verdict = classifyCronJobForOwnerUpgrade(job, options);
    if (verdict.action === "promote") {
      job.payload.origin = "operator";
      promoted += 1;
    } else if (verdict.action === "already-operator") {
      alreadyOperator += 1;
    } else if (verdict.action === "channel-creator-skipped") {
      channelCreatorSkipped += 1;
    } else if (verdict.action === "missing-payload") {
      missingPayload += 1;
    } else {
      outsideMaker += 1;
    }
  }
  return { total: jobs.length, promoted, alreadyOperator, outsideMaker, channelCreatorSkipped, missingPayload };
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
    if (!job?.payload || typeof job.payload !== "object") {
      continue;
    }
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
