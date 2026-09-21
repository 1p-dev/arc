/**
 * The vocabulary of an open publication, before any of it is stored or served.
 *
 * An open publication is the SECOND admission class: a sandboxed agent reachable
 * by anybody at a plain A2A endpoint, with no pairing, no signature and no
 * caller identity. `planning/a2a-agent-sharing/docs/open-publications.md` owns
 * the design and the threat model; this file owns the words, the states, the
 * numbers and the one reserved identifier the whole thing hangs off.
 *
 * WHY A RESERVED GRANTEE AND NOT A PEER ROW. An anonymous caller is a grant with
 * no peer. Every A2A record already separates the peer, the approval, the
 * registration and the conversation, and an open publication is genuinely one
 * approval, by the operator, to use one published agent in the export direction.
 * The only field with no honest value is `grantee_peer_id`, so it carries
 * `@open` and `a2a_peers` is never written. A synthetic peer row would need a
 * `key_id`, the column is `NOT NULL UNIQUE`, and `getA2aPeerByKeyId` is on the
 * authentication path: any value put there is a value the signature verifier
 * might one day match. `@open` is not a UUID and `upsertA2aPeer` mints UUIDs, so
 * no peer row can carry it, which is checkable rather than merely intended.
 *
 * WHY THE CAPS ARE COLUMNS AND NOT CONSTANTS. Changing one is an operator edit,
 * not a release. The values below are the DEFAULTS a publication is created
 * with; the row is the authority afterwards.
 *
 * NO BUSINESS LIMIT IS ON UNLESS THE OPERATOR CHOSE IT (operator ruling,
 * 2026-09-20): "the skill for sandboxed agents should ask if the users want
 * that kind of limit protection first, maybe they don't - imagine a customer
 * gets cut off because of an arbitrrary limit during a sales call!" and "the
 * system should allow a share to be re-used indefinitely if needed, for the
 * sandboxed agents.. that's the point". So the three caps that are about spend
 * and privacy rather than abuse -- the daily allowance, the turns a conversation
 * may take and the retention window -- are NULLABLE, null MEANS UNLIMITED, and
 * null is what a link is opened with. The flood, concurrency and runaway guards
 * below stay on always, because they are abuse protection rather than a business
 * limit, and they are sized so an ordinary conversation never meets one.
 *
 * A NUMBER THAT USED TO BE DERIVED AND IS NOT ANY MORE. The per-conversation
 * turn cap was bounded below `TEAM_CHAT_MAX_CAUSAL_HOPS` at validation, on the
 * reasoning that an open conversation never resets its causal chain and would
 * silently stop answering at the hop bound. The same ruling settles that the
 * other way: the hop bound is for agent loops, each visitor message starts a
 * fresh chain, and a conversation with a person is never ended by it. So there
 * is no derived ceiling here, the 101st and the 1000th turn of an open
 * conversation are admitted when no limit is set, and `limits.ts` owns the one
 * question "is a limit set, and is it met".
 */

import { A2A_INCOMING_GRANT_DIRECTION, type A2aGrantDirection } from "../../canon/a2a-grant-state.js";

/**
 * The grantee id of every open grant, and it is not a peer id.
 *
 * `@` cannot begin a UUID, so the literal can never collide with a row
 * `upsertA2aPeer` minted, and the `@` is what makes it obviously reserved to a
 * person reading a grant row.
 */
export const A2A_OPEN_GRANTEE_PEER_ID = "@open";

export function isA2aOpenGranteePeerId(value: unknown): boolean {
  return value === A2A_OPEN_GRANTEE_PEER_ID;
}

/**
 * How an operator surface names the grantee of an open grant.
 *
 * One owner, because three places had the same fallback and all three of them
 * said "a peer" for a link that has no peer on the other end: the revocation
 * notice, the unpublish sweep's notice and the management tool's own sentence.
 */
export const A2A_OPEN_GRANTEE_LABEL = "the public link";

export function a2aGranteeLabel(
  granteePeerId: string,
  peer: { label?: string; keyId: string } | null | undefined,
): string {
  if (isA2aOpenGranteePeerId(granteePeerId)) {
    return A2A_OPEN_GRANTEE_LABEL;
  }
  return peer?.label ?? peer?.keyId.slice(0, 12) ?? "a peer";
}

/**
 * An open grant is an EXPORT grant: somebody else using an agent we published.
 *
 * Named rather than spelled, so the one place that creates an open grant and the
 * one place that looks it up cannot disagree about which way it points.
 */
export const A2A_OPEN_GRANT_DIRECTION: A2aGrantDirection = A2A_INCOMING_GRANT_DIRECTION;

/**
 * Where the open endpoint lives.
 *
 * A literal here rather than an import of `A2A_HTTP_ROUTE_PREFIX`, because that
 * constant sits in `pairing/peer-client.ts` beside the signing transport and
 * this module is reached from the store, the tool and the notices. The copy is
 * pinned to its owner by `types.test.ts`, which is the same copy-and-pin the
 * canon uses wherever an import is not free.
 */
export const A2A_OPEN_ROUTE_PREFIX = "/__a2a__/open";

/** The address an operator sends somebody. The token IS the credential. */
export function a2aOpenUrl(params: { origin: string; token: string }): string {
  return `${params.origin}${A2A_OPEN_ROUTE_PREFIX}/${encodeURIComponent(params.token)}`;
}

/**
 * What an open publication is doing.
 *
 * `pending` admits nobody and is what an AGENT may create: it is a proposal with
 * the terms filled in, waiting for a person. `open` admits anyone within the
 * caps. `suspended` admits nobody and keeps its conversations, which is why it
 * is a state on this row rather than a revocation of the grant: `revoked` stays
 * terminal (`canon/a2a-grant-state.ts`) and suspending must be undoable.
 *
 * There is no `closed`. Closing revokes the grant terminally and takes the row
 * away, so re-opening mints a fresh grant and a fresh token rather than
 * resurrecting an approval a person ended.
 */
export const A2A_OPEN_PUBLICATION_STATES = ["pending", "open", "suspended"] as const;

export type A2aOpenPublicationState = (typeof A2A_OPEN_PUBLICATION_STATES)[number];

export function isA2aOpenPublicationState(value: unknown): value is A2aOpenPublicationState {
  return typeof value === "string" && (A2A_OPEN_PUBLICATION_STATES as readonly string[]).includes(value);
}

/**
 * Why a publication is suspended, in the two words an operator has to tell
 * apart: they did it, or the instance did it to them.
 */
export const A2A_OPEN_SUSPENSION_REASONS = ["operator", "not_sandboxed"] as const;

export type A2aOpenSuspensionReason = (typeof A2A_OPEN_SUSPENSION_REASONS)[number];

export function isA2aOpenSuspensionReason(value: unknown): value is A2aOpenSuspensionReason {
  return typeof value === "string" && (A2A_OPEN_SUSPENSION_REASONS as readonly string[]).includes(value);
}

/**
 * Every bound on what a stranger may spend, as one shape.
 *
 * The buckets are the conversation, the address, the publication and the turn,
 * and the conversation is the primary one: keying a limiter on the address alone
 * rate limits carrier-grade NAT three times as often as anything else while the
 * bot rate is identical, which is collateral damage rather than detection. An
 * open publication already has a per-visitor token that it did not have to
 * invent, the server-issued conversation id.
 *
 * THREE OF THEM ARE NULLABLE AND NULL MEANS UNLIMITED. They are the three that
 * bound a bill or a retention window rather than an abuser, and the operator
 * chooses each one or does not. Everything else is a number always.
 *
 * Message text per turn is deliberately NOT here: it is the existing inline
 * user-turn limit, which belongs to the receiving queue, and a column would be
 * a second owner of somebody else's number.
 */
export type A2aOpenCaps = {
  /**
   * Turns over one conversation's whole life, or null for as many as it takes.
   *
   * Null by default. A customer mid-sales-call is not cut off by a number
   * nobody chose, and the causal-hop bound does not end the conversation
   * either: each visitor message starts a fresh chain.
   */
  turnsPerConversation: number | null;
  /** Turns a minute inside one conversation. A flood guard, always on. */
  turnsPerMinutePerConversation: number;
  /** New conversations an hour from one address, IPv6 bucketed by /64. */
  newConversationsPerHourPerAddress: number;
  /** Conversations held open at once across the publication. */
  concurrentConversations: number;
  /** New conversations a minute across the publication. */
  newConversationsPerMinute: number;
  /** Turns a minute across the publication. */
  turnsPerMinute: number;
  /** Streams held open at once across the publication. */
  concurrentStreams: number;
  /** Streams held open at once from one address. */
  concurrentStreamsPerAddress: number;
  /** Model and tool round trips inside one turn. A runaway guard, always on. */
  roundTripCeiling: number;
  /** How long one open stream may be held, in milliseconds. */
  streamDeadlineMs: number;
  /**
   * Accepted turns in one rolling twenty-four hours from first use, or null for
   * no daily bound at all. Null by default: this is the operator's bill and
   * their choice, and nobody else's guess.
   */
  dailyAllowance: number | null;
  /**
   * Days a conversation with no message survives before it is deleted, or null
   * to keep it until the operator says otherwise.
   *
   * Null by default, which is the honest reading of "a share is reusable
   * indefinitely": a returning visitor's conversation continues for as long as
   * the operator keeps conversations. It also means a stranger's transcript is
   * kept until somebody sets a window, and the page has to say so.
   */
  retentionDays: number | null;
};

/**
 * WHICH BUCKET EACH CAP IS COUNTED IN, stated as data rather than inferred from
 * a name, because getting it wrong has one specific and expensive shape.
 *
 * `transport/grant-budget.ts` bounds what one approved peer may spend and keys
 * on the GRANT, which is exactly right for a peer a person approved. It is
 * exactly wrong here: every visitor to an open publication shares ONE grant,
 * the `@open` one, so reusing that budget as it stands would put every stranger
 * in the world into a single bucket. One abusive caller would exhaust it for
 * every honest visitor, and no per-caller bound would exist at all. Found by
 * the independent re-review of section 02's chunk B fixes.
 *
 * So the open caps are keyed on the CONVERSATION first, which is the per-visitor
 * token an open publication already has and did not have to invent, on the
 * vouched address second as a backstop, and on the publication only for the
 * totals an operator cares about. Chunk C reads this map; it does not reach for
 * the paired budget.
 */
export const A2A_OPEN_CAP_BUCKETS = {
  turnsPerConversation: "conversation",
  turnsPerMinutePerConversation: "conversation",
  newConversationsPerHourPerAddress: "address",
  concurrentStreamsPerAddress: "address",
  concurrentConversations: "publication",
  newConversationsPerMinute: "publication",
  turnsPerMinute: "publication",
  concurrentStreams: "publication",
  dailyAllowance: "publication",
  retentionDays: "publication",
  roundTripCeiling: "turn",
  streamDeadlineMs: "stream",
} as const satisfies Record<keyof A2aOpenCaps, string>;

export type A2aOpenCapBucket = (typeof A2A_OPEN_CAP_BUCKETS)[keyof typeof A2A_OPEN_CAP_BUCKETS];

export const A2A_OPEN_CAP_KEYS = [
  "turnsPerConversation",
  "turnsPerMinutePerConversation",
  "newConversationsPerHourPerAddress",
  "concurrentConversations",
  "newConversationsPerMinute",
  "turnsPerMinute",
  "concurrentStreams",
  "concurrentStreamsPerAddress",
  "roundTripCeiling",
  "streamDeadlineMs",
  "dailyAllowance",
  "retentionDays",
] as const satisfies readonly (keyof A2aOpenCaps)[];

/**
 * WHICH CAPS ARE THE OPERATOR'S CHOICE AND WHICH ARE ALWAYS ON.
 *
 * The split is the operator's ruling stated as data, because the notice they
 * get when a link opens has to say which protections are on and which are off,
 * and a page that derived that from a list of names would drift from the one
 * that derived it from the defaults.
 *
 * A BUSINESS LIMIT bounds a bill or a retention window. It is nullable, it is
 * null unless the operator chose a number, and it is the thing that would cut a
 * customer off mid-conversation if somebody guessed it for them.
 *
 * AN ALWAYS-ON GUARD bounds abuse. It cannot be turned off, only adjusted, and
 * every default below is sized so that an ordinary conversation -- a long sales
 * call included -- never meets one.
 */
export const A2A_OPEN_BUSINESS_LIMITS = ["turnsPerConversation", "dailyAllowance", "retentionDays"] as const;

export type A2aOpenBusinessLimit = (typeof A2A_OPEN_BUSINESS_LIMITS)[number];

export function isA2aOpenBusinessLimit(key: keyof A2aOpenCaps): key is A2aOpenBusinessLimit {
  return (A2A_OPEN_BUSINESS_LIMITS as readonly string[]).includes(key);
}

export const A2A_OPEN_ALWAYS_ON_GUARDS = A2A_OPEN_CAP_KEYS.filter(
  (key): key is Exclude<keyof A2aOpenCaps, A2aOpenBusinessLimit> => !isA2aOpenBusinessLimit(key),
);

/**
 * What a publication is opened with unless somebody says otherwise.
 *
 * THE THREE BUSINESS LIMITS ARE NULL, which is the ruling: no daily allowance,
 * no per-conversation turn cap, no retention window until an operator asks for
 * one. The agent's job is to ASK before it opens the link, with the trade-off
 * in plain words, and to open it with exactly what they answered.
 *
 * THE GUARDS ARE SIZED SO AN ORDINARY CONVERSATION NEVER MEETS ONE, and every
 * one of them was raised from the number the design chose when the allowance
 * was doing the bounding:
 *
 *   turnsPerMinutePerConversation  6 -> 30. Six is one message every ten
 *                                  seconds, which a person in a hurry beats. A
 *                                  message every two seconds, sustained, is not
 *                                  a person.
 *   newConversationsPerHourPerAddress
 *                                  10 -> 120. An office, a school or a cafe is
 *                                  one address and more than ten people.
 *   concurrentConversations        50 -> 500. Fifty live chats is an ordinary
 *                                  busy hour on a website, not an attack.
 *   newConversationsPerMinute      20 -> 120.
 *   turnsPerMinute                 60 -> 600, across the whole publication.
 *   concurrentStreams              50 -> 500, one per live conversation.
 *   concurrentStreamsPerAddress    2 -> 8. Two tabs and a retry is three.
 *   roundTripCeiling               12 -> 64. Twelve was half of a
 *                                  multiplication with the daily allowance, and
 *                                  that allowance is gone; what is left is a
 *                                  runaway guard, so it is set where no honest
 *                                  answer reaches it and a loop still stops.
 *   streamDeadlineMs               120 s -> 300 s. An agent that thinks for two
 *                                  minutes is working, not abandoned; the
 *                                  socket's own `close` is what ends an
 *                                  abandoned stream, and this is the backstop.
 */
export const A2A_OPEN_DEFAULT_CAPS: A2aOpenCaps = {
  turnsPerConversation: null,
  turnsPerMinutePerConversation: 30,
  newConversationsPerHourPerAddress: 120,
  concurrentConversations: 500,
  newConversationsPerMinute: 120,
  turnsPerMinute: 600,
  concurrentStreams: 500,
  concurrentStreamsPerAddress: 8,
  roundTripCeiling: 64,
  streamDeadlineMs: 300_000,
  dailyAllowance: null,
  retentionDays: null,
};

/**
 * The ceiling on each cap, and why each one has the value it has.
 *
 * A ceiling is a guard against a fat finger or a model that proposed a number
 * with too many zeroes in it, and nothing more. It is NOT where a business
 * limit comes from: a business limit that is not set has no ceiling to hit,
 * because it is not a number at all.
 *
 *   turnsPerConversation  No longer derived from `TEAM_CHAT_MAX_CAUSAL_HOPS`.
 *                         The hop bound is for agent loops; a visitor's message
 *                         starts a fresh chain, so a long conversation with a
 *                         person does not walk into it. An operator may set any
 *                         number, and setting none is the default.
 *   streamDeadlineMs      Ten minutes is the reply watcher's own deadline
 *                         (`conversation/reply-source.ts:249`), so a longer open
 *                         deadline bounds nothing that is not already bounded.
 */
export const A2A_OPEN_CAP_GENERAL_MAXIMUM = 10_000;

export const A2A_OPEN_CAP_MAXIMA: Readonly<Record<keyof A2aOpenCaps, number>> = {
  turnsPerConversation: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  turnsPerMinutePerConversation: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  newConversationsPerHourPerAddress: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  concurrentConversations: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  newConversationsPerMinute: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  turnsPerMinute: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  concurrentStreams: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  concurrentStreamsPerAddress: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  roundTripCeiling: 1_000,
  streamDeadlineMs: 600_000,
  dailyAllowance: A2A_OPEN_CAP_GENERAL_MAXIMUM,
  retentionDays: 3_650,
};

/**
 * Accepted messages a minute from one client address: the one always-on flood
 * guard that is ENFORCED today (`flood-guard.ts`), beside the per-address
 * stream cap on the row. An office is one address, so it is generous; a person
 * typing never meets it. A constant and not a column: there is one limiter for
 * the instance and it takes one number.
 */
export const A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS = 60;

/**
 * How many open turns may execute at once, for the whole instance.
 *
 * NOT A PER-PUBLICATION FACT, and it was one. A global lane has ONE static
 * width, so a column per publication is a second owner by construction, and the
 * obvious reconciliation is the wrong one: largest-wins would let one
 * publication raise the concurrency another publication's operator deliberately
 * lowered, which makes every other number in the caps table a ceiling and this
 * one not a ceiling at all. If anything ever does read per-publication numbers
 * for this, it takes the MINIMUM.
 *
 * Conservative by default: open visitors serialise against one another four at
 * a time, which is the point. Under load a stranger waits and the operator does
 * not.
 */
export const A2A_OPEN_DEFAULT_LANE_WIDTH = 4;

/** The widest an operator may make it. Beyond this the lane stops being one. */
export const A2A_OPEN_MAX_LANE_WIDTH = 32;

/** What the page shows an operator about a link they opened. */
export type A2aOpenCounters = {
  /** Conversations opened inside the current allowance window. */
  conversations: number;
  /** Turns reserved against the allowance inside the current window. */
  turnsUsed: number;
  /** Callers refused inside the current window. */
  refusals: number;
  /** The last refusal's reason. An operator fact, never a caller's. */
  lastRefusalReason?: string;
  lastRefusalAtMs?: number;
};

export const A2A_OPEN_ZERO_COUNTERS: A2aOpenCounters = { conversations: 0, turnsUsed: 0, refusals: 0 };

/**
 * One open publication.
 *
 * The TOKEN IS NOT HERE, and that is the point: only its hash is stored, so a
 * row read by anything cannot leak the credential, and an operator who loses the
 * link rotates rather than reads it back. Section 01 already does exactly this
 * for a pairing code that is far weaker and lives for minutes.
 */
export type A2aOpenPublication = {
  /** The `a2a_published_agents` row this opens. One open row per publication. */
  publicationId: string;
  state: A2aOpenPublicationState;
  /** The `@open` grant, once a person has confirmed. Absent while pending. */
  grantId?: string;
  /** SHA-256 of the open token, hex. Absent while pending. */
  tokenHash?: string;
  tokenRotatedAtMs?: number;
  caps: A2aOpenCaps;
  counters: A2aOpenCounters;
  /**
   * Web origins a browser request must arrive from. Empty means any.
   *
   * A misconfiguration guard and not a cost control: `Origin` is set by the
   * browser and anything that is not a browser sets it to whatever it likes.
   */
  originAllowlist: string[];
  /**
   * TRUE when the stored list could not be read, which is not the same as empty.
   *
   * The column only ever NARROWS what may reach the endpoint, so a value this
   * build cannot parse collapsing to `[]` would read as "no browser
   * restriction": the fail-OPEN direction for the one control an operator set
   * deliberately. Admission refuses outright instead, and the flag is what says
   * why. Empty and unreadable are two different facts and only one of them is
   * the operator's.
   */
  originAllowlistUnreadable: boolean;
  /** One line of the operator's own words, carried to a refused visitor. */
  visitorNotice?: string;
  /**
   * Whether the tools an open turn is denied by default are restored.
   *
   * `timer`, `operator_notify`, `user_prompt`, `onboarding_complete`,
   * `suggestion_record`, `todo` and `call_say`, together, for an operator who
   * genuinely wants visitor suggestions or visitor-triggered notifications.
   * Read by chunk B's allow-list; the column is here so it needs no migration.
   */
  restoreWithheldTools: boolean;
  suspensionReason?: A2aOpenSuspensionReason;
  suspendedAtMs?: number;
  /** When the rolling allowance window started, which is first use. */
  allowanceWindowStartedAtMs?: number;
  openedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
};

/**
 * What the CALLER OPENING THE LINK says about it, agent or person alike.
 *
 * Deliberately the three business limits plus the two browser-facing settings,
 * and not the always-on guards: the guards are abuse protection an operator
 * adjusts on the page when they have a reason, while these are the questions the
 * skill tells an agent to ASK before it opens anything. Omitting one leaves it
 * at its default, and the default for all three limits is none.
 *
 * `null` is a real answer here and it is the common one: it means the operator
 * was asked and said they did not want that limit.
 */
export type A2aOpenProposal = {
  dailyAllowance?: number | null;
  turnsPerConversation?: number | null;
  retentionDays?: number | null;
  originAllowlist?: readonly string[];
  visitorNotice?: string;
};

/** What anybody may change afterwards, which is everything. */
export type A2aOpenSettingsPatch = Partial<A2aOpenCaps> & {
  originAllowlist?: readonly string[];
  visitorNotice?: string | null;
  restoreWithheldTools?: boolean;
};
