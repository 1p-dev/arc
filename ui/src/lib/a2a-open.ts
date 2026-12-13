/**
 * What a page says about a public link, in the words the runtime owns.
 *
 * A copy, and a deliberate one, in the manner of `a2a-connections.ts`: the owner
 * is `runtime/src/a2a/open/limits.ts` and the denial vocabulary is
 * `runtime/src/a2a/open/admission.ts`. The UI cannot import across the wire, so
 * the choice is copy-and-pin or restate-the-logic, and a copy pinned by a test
 * beside the runtime owner is the lesser evil. That pin is
 * `runtime/src/a2a/open/limits.ui-parity.test.ts`.
 *
 * WHY THE WORDS AND NOT A JUDGEMENT OF OUR OWN. The operator's ruling of
 * 2026-09-20 makes a business limit the operator's choice: "maybe they don't -
 * imagine a customer gets cut off because of an arbitrrary limit during a sales
 * call". Which means the page has to tell them which protections they have and
 * which they have not, before they open anything, and a page that wrote its own
 * version of those sentences would drift from the notice the same operator gets
 * in their chat and from the answer their agent gets from the tool.
 *
 * `null` is no limit. It is not a large number, it is not `Infinity`, and it is
 * not zero. A surface that renders `null` as `0` tells an operator the opposite
 * of what is true.
 */

import type { A2aOpenCaps, A2aOpenState } from "@/lib/a2a-connections";

/** The three an operator chooses. The other nine are guards and always set. */
export const A2A_OPEN_BUSINESS_LIMITS = [
  "turnsPerConversation",
  "dailyAllowance",
  "retentionDays",
] as const;

export type A2aOpenBusinessLimit = (typeof A2A_OPEN_BUSINESS_LIMITS)[number];

/** What the operator chose, as the three values a form holds. */
export type A2aOpenBusinessCaps = Pick<A2aOpenCaps, A2aOpenBusinessLimit>;

/** Whether this cap bounds anything at all. */
export function isA2aOpenLimitSet(limit: number | null | undefined): limit is number {
  return typeof limit === "number" && Number.isFinite(limit);
}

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

export function describeA2aOpenBusinessLimits(caps: A2aOpenBusinessCaps): A2aOpenProtectionSummary {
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
 * It names only the guards the runtime enforces, per network address and across
 * the link. The messages-a-minute number is the runtime's constant
 * (`A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS`), copied here because the UI cannot
 * import it; `limits.ui-parity.test.ts` compares the two sentences whole, so
 * the copy cannot drift.
 */
export function describeA2aOpenAlwaysOnGuards(caps: A2aOpenCaps): string {
  const streamSeconds = Math.ceil(caps.streamDeadlineMs / 1000);
  return (
    `Flood protection is always on and is not affected by any of that: ` +
    `from one network address, 60 messages a minute, ` +
    `${caps.newConversationsPerHourPerAddress} new conversations an hour ` +
    `and ${caps.concurrentStreamsPerAddress} replies open at once; ` +
    `across the link, ${caps.turnsPerMinute} messages a minute, ` +
    `${caps.newConversationsPerMinute} new conversations a minute, ` +
    `${caps.concurrentStreams} replies open at once ` +
    `and streams up to ${streamSeconds} seconds.`
  );
}

/**
 * What the form says instead, before any link exists and before any click.
 *
 * The retention half of it is the reason this sentence is written out here at
 * all: with no retention window a stranger's chat stays until somebody deletes
 * it, which is a privacy posture the operator is choosing, so they are told
 * before they choose rather than after.
 */
export const A2A_OPEN_GUARDS_BEFORE_OPENING =
  "Flood protection is always on and is not something you turn off here. " +
  "Its exact sizes appear on the link once it exists.";

/**
 * Why a refused visitor was refused, for the counter on the page.
 *
 * The visitor is never told which of these it was -- the endpoint answers one
 * token whatever went wrong, so a caller cannot learn whether their address is
 * real. The OPERATOR may know, because it is their link, and the count means
 * nothing without it: "412 refusals" reads as an attack and may be one
 * suspended link answering the same person all afternoon.
 */
const A2A_OPEN_DENIAL_SENTENCES: Record<string, string> = {
  unknown_open_token: "an address that is not this one, or one that has been rotated away",
  publication_suspended: "the link is suspended, so it turned them away",
  publication_pending: "the link never finished opening, so it admits nobody",
  grant_unusable: "the access behind the link has ended",
  unknown_publication: "the shared agent behind the link has gone",
  not_sandboxed: "the agent left the jail, so the link stopped admitting anyone",
  origin_allowlist_unreadable: "the list of websites allowed to use it could not be read",
};

export function a2aOpenDenialSentence(reason: string | undefined): string | null {
  if (!reason) return null;
  // An unknown token still gets an answer: a counter that goes quiet on a new
  // refusal reads as a page that lost the number.
  return A2A_OPEN_DENIAL_SENTENCES[reason] ?? reason;
}

/** What a link is doing, in the operator's terms rather than the column's. */
export function a2aOpenStateWords(state: A2aOpenState): string {
  return state === "open" ? "Live" : "Suspended";
}

/**
 * Why a link stopped admitting, when the runtime says it suspended itself.
 *
 * `not_sandboxed` is the one an operator did not do and must not read as their
 * own doing: an agent left the jail and the publication suspended itself the
 * next time anybody knocked.
 */
export function a2aOpenSuspensionSentence(reason: "operator" | "not_sandboxed" | undefined): string | null {
  if (reason === "not_sandboxed") {
    return "This suspended itself because the agent is no longer sandboxed. Put it back in the jail, then resume.";
  }
  if (reason === "operator") return "Suspended from here.";
  return null;
}
