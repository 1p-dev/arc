/**
 * "Is a limit set, and has it been met" -- asked in one place.
 *
 * The operator's ruling of 2026-09-20 makes a business limit optional: "the
 * skill for sandboxed agents should ask if the users want that kind of limit
 * protection first, maybe they don't - imagine a customer gets cut off because
 * of an arbitrrary limit during a sales call!". So every cap reader has to tell
 * "no limit" apart from "a limit of zero", and a module that each wrote for
 * itself would get that wrong once and quietly cut somebody off.
 *
 * `null` is no limit. It is not a large number, it is not `Infinity`, and it is
 * not zero: a counter still counts, because the page shows an operator what
 * their link is doing whether or not they bounded it. What changes is only
 * whether anything refuses.
 *
 * THE COUNTER AND THE LIMIT ARE DIFFERENT THINGS and this file is where that is
 * stated. `store.ts` owns the durable per-conversation count and keeps counting
 * past any number; this decides whether the count matters. That is what makes
 * the 101st and the 1000th turn of an open conversation admissible when nobody
 * set a cap, which the ruling requires and a test pins.
 */

import {
  A2A_OPEN_BUSINESS_LIMITS,
  A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS,
  isA2aOpenBusinessLimit,
  type A2aOpenCaps,
  type A2aOpenBusinessLimit,
} from "./types.js";

/** Whether this cap bounds anything at all. */
export function isA2aOpenLimitSet(limit: number | null | undefined): limit is number {
  return typeof limit === "number" && Number.isFinite(limit);
}

/**
 * Whether one more unit would cross the limit, given what has been used.
 *
 * False whenever no limit is set, which is the whole point. `used` is what has
 * already been spent, so the comparison is `>=`: with a limit of 20 the
 * twenty-first turn is the one refused.
 */
export function a2aOpenLimitMet(used: number, limit: number | null | undefined): boolean {
  return isA2aOpenLimitSet(limit) && used >= limit;
}

/**
 * What an operator is told a link is protected by, and what it is not.
 *
 * The ruling says the notice lists "which protections are on and which are
 * off", so the sentences live beside the split rather than in whichever surface
 * happened to need them first. Each line names the number, because a protection
 * an operator cannot see the size of is one they cannot judge.
 */
const BUSINESS_LIMIT_WORDS: Record<A2aOpenBusinessLimit, { on: (value: number) => string; off: string }> = {
  turnsPerConversation: {
    on: (value) => `each conversation stops after ${value} turns`,
    off: "a conversation may run as long as it needs to",
  },
  dailyAllowance: {
    on: (value) => `${value} turns a day, rolling from first use`,
    off: "no daily turn allowance",
  },
  retentionDays: {
    on: (value) => `a visitor's chat is deleted after ${value} days of silence`,
    off: "visitors' chats are kept until you delete them",
  },
};

export type A2aOpenProtectionSummary = {
  /** Business limits the operator chose, said plainly. */
  on: string[];
  /** Business limits nobody chose, said just as plainly. */
  off: string[];
};

export function describeA2aOpenBusinessLimits(caps: A2aOpenCaps): A2aOpenProtectionSummary {
  const on: string[] = [];
  const off: string[] = [];
  for (const key of A2A_OPEN_BUSINESS_LIMITS) {
    const value = caps[key];
    if (isA2aOpenLimitSet(value)) {
      on.push(BUSINESS_LIMIT_WORDS[key].on(value));
    } else {
      off.push(BUSINESS_LIMIT_WORDS[key].off);
    }
  }
  return { on, off };
}

/**
 * The one sentence that says what is always true, whatever the operator chose.
 *
 * Kept beside the summary so a surface cannot show the "off" list without it
 * and leave a reader thinking the link has no protection at all.
 *
 * IT NAMES WHAT IS ENFORCED AND NOTHING ELSE. It used to list six guards, from
 * the numbers on the row, while nothing read five of them: a sentence an
 * operator would have relied on and that no code stood behind. Every guard
 * named here is enforced by `flood-guard.ts` and `request-handler.ts`. When
 * another is built it joins this sentence in the same commit.
 */
export function describeA2aOpenAlwaysOnGuards(caps: A2aOpenCaps): string {
  const streamSeconds = Math.ceil(caps.streamDeadlineMs / 1000);
  return (
    `Flood protection is always on and is not affected by any of that: ` +
    `from one network address, ${A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS} messages a minute, ` +
    `${caps.newConversationsPerHourPerAddress} new conversations an hour ` +
    `and ${caps.concurrentStreamsPerAddress} replies open at once; ` +
    `across the link, ${caps.turnsPerMinute} messages a minute, ` +
    `${caps.newConversationsPerMinute} new conversations a minute, ` +
    `${caps.concurrentStreams} replies open at once ` +
    `and streams up to ${streamSeconds} seconds.`
  );
}

/** Both halves, as the one paragraph a notice and a tool answer both carry. */
export function describeA2aOpenProtections(caps: A2aOpenCaps): string {
  const { on, off } = describeA2aOpenBusinessLimits(caps);
  const chosen = on.length > 0 ? `Limits you chose: ${on.join("; ")}.` : "You chose no limits.";
  const absent = off.length > 0 ? ` Off: ${off.join("; ")}.` : "";
  return `${chosen}${absent} ${describeA2aOpenAlwaysOnGuards(caps)}`;
}

/**
 * Which caps a cap key may be null for.
 *
 * Exported so the validator and the store agree with the type rather than each
 * carrying its own copy of the list.
 */
export function a2aOpenCapMayBeUnlimited(key: keyof A2aOpenCaps): boolean {
  return isA2aOpenBusinessLimit(key);
}

/**
 * What a VISITOR is told when the acceptance point says no, and the token that
 * says which guard it was.
 *
 * NOT AN ERROR, ON PURPOSE. A2A has no code for a rate limit or a spent quota,
 * and the SDK's transport turns anything a handler throws into a JSON-RPC error
 * a stock client shows as a failure. The person on the other end is somebody's
 * customer, so the answer is an ordinary agent `Message`: any client renders
 * it, the conversation is not destroyed, and `metadata.reason` carries the
 * token for a client that wants its own words or its own language.
 *
 * The operator's `visitorNotice` replaces the sentence for THEIR limits only
 * (`a2aOpenVisitorRefusalText`). For those these are the fallback, and they say
 * nothing about whose limit it was.
 */
export const A2A_OPEN_VISITOR_REFUSALS = {
  conversation_turn_limit:
    "This conversation has reached its limit. Please start a new one or get in touch another way.",
  daily_allowance: "This assistant has answered as many messages as it can today. Please try again later.",
  too_many_messages: "You are sending messages too quickly. Please wait a minute and try again.",
  too_many_streams: "Too many replies are open from your network at once. Please close one and try again.",
  too_many_conversations:
    "Too many conversations have been started from your network in the last hour. Please carry on in one you have, or try again later.",
  message_too_large: "This message is too long to send. Please shorten it and try again.",
  duplicate_message:
    "This message has the same id as one already sent in this conversation, so it was not sent again. Each message needs an id of its own.",
} as const;

export type A2aOpenVisitorRefusalReason = keyof typeof A2A_OPEN_VISITOR_REFUSALS;

/** The metadata key the reason rides under on the refusing `Message`. */
export const A2A_OPEN_VISITOR_REFUSAL_METADATA_KEY = "reason";

/**
 * The refusals the operator's own line speaks for: the two limits THEY chose.
 *
 * `visitorNotice` is the operator's answer to "what should somebody be told
 * when my limit stops them", and it is usually written for exactly that: "we
 * have answered all we can today, call us". Shown for a flood guard it greeted
 * somebody who had only typed fast, or opened a third tab, with a sentence
 * about a limit they had not met, and without the one thing they could do about
 * it (the public endpoint review's N10). Every other refusal is this build's
 * guard, and says this build's sentence.
 */
export const A2A_OPEN_OPERATOR_LIMIT_REFUSALS = [
  "conversation_turn_limit",
  "daily_allowance",
] as const satisfies readonly A2aOpenVisitorRefusalReason[];

/** What a visitor refused for `reason` reads: the operator's line for their limits, this build's otherwise. */
export function a2aOpenVisitorRefusalText(reason: A2aOpenVisitorRefusalReason, visitorNotice?: string): string {
  const operators = (A2A_OPEN_OPERATOR_LIMIT_REFUSALS as readonly string[]).includes(reason);
  return (operators ? visitorNotice : undefined) ?? A2A_OPEN_VISITOR_REFUSALS[reason];
}
