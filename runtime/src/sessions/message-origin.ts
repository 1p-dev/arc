/**
 * Where a message came from: one fixed origin, set where it enters a session
 * and never rewritten by a later hop (private-repo/1p/plans/
 * session-compaction-strategies/decisions/2026-nov/07-agents.md, "Every message
 * has one immutable origin").
 *
 * - `operator`: the operator, by any of their own doors (the dashboard, their
 *   channel accounts, their own phone number, their own harness).
 * - `contact`: somebody else on a channel or a phone line.
 * - `hook`: a webhook this instance was configured to accept.
 * - `cron`: a scheduled job.
 * - `api`: an app or client on the API that is not the operator.
 * - `remote`: a person or an agent on another instance.
 * - `trusted`: a person the operator trusts to write to a chat of theirs, whose message the runtime passed into it
 *   (`agents/team-chat/trusted-contact.ts`). Outside like every other person, with fewer tools than most.
 *
 * A turn's origin is the stamp of the message that started it, and a message
 * one session sends another carries the stamp of the turn that sent it. So a
 * turn descended from a contact's turn is a contact's, however many sessions
 * the work passed through. Two rules read it and nothing else: whether a turn
 * may change what stays in its session (`agents/pins/turn-origin-is-operator.ts`:
 * pins, compaction settings and the tools offered to an empty decision; never
 * for reach), and the inside rule, `insideTurnDrives`
 * (`agents/tools/policy/operator-devices.ts`): whether it may drive coding
 * harnesses or reach the operator's paired devices by any surface. A message
 * with no stamp is outside.
 *
 * INSIDE IS ONLY EVER `operator`. The operator's origin is stamped at their own
 * doors and copied onto everything an inside turn sends, starts or schedules,
 * so this installation's own agents carry it on every turn their work for the
 * operator wakes. The inside rule takes it only when a turn or a row recorded
 * it: a system entry in a chat that records nothing takes its door's origin
 * for pins and the tools it is offered, as before, but marked `doorDefault`,
 * and the inside rule refuses a turn so marked.
 */

import type { SessionKeyChatType } from "./session-key-utils.js";
import {
  mergeScheduledJobsCarriers,
  type ScheduledJobMakers,
  type ScheduledJobsStamp,
  scheduledJobsStamp,
} from "./turn-scheduled-jobs.js";

/**
 * Every origin a message can carry. A person outside who wrote on a channel or called is one of four (A-1127-14,
 * Frank 27 Nov 12:15): `direct`, a contact in their own direct chat with this installation; `group`, a member of a
 * group or channel chat; `phone`, a caller; and `contact`, one of those whose kind is not known (every record written
 * before the kind was kept, and a channel chat whose type its key does not say). The kind is the origin itself, so it
 * travels through every hand-on that copies an origin. Only `direct` is ever a direct contact: an unknown kind never is.
 */
export const MESSAGE_ORIGINS = [
  "operator",
  "contact",
  "direct",
  "group",
  "phone",
  "hook",
  "cron",
  "api",
  "remote",
  "trusted",
] as const;

export type MessageOrigin = (typeof MESSAGE_ORIGINS)[number];

export function isMessageOrigin(value: unknown): value is MessageOrigin {
  return typeof value === "string" && (MESSAGE_ORIGINS as readonly string[]).includes(value);
}

/** The `origin` field a message's provenance carries, or nothing for an unstamped one. */
export function originStamp(origin: MessageOrigin | undefined): { origin?: MessageOrigin } {
  return origin ? { origin } : {};
}

/** A person outside who wrote on a channel or called, of any kind (`MESSAGE_ORIGINS`), a trusted one included. */
export function isContactOrigin(origin: MessageOrigin | undefined): boolean {
  return (
    origin === "contact" || origin === "direct" || origin === "group" || origin === "phone" || origin === "trusted"
  );
}

/** A turn from inside this installation: the operator's, and nothing else. An unstamped turn is outside. */
export function isInsideOrigin(origin: MessageOrigin | undefined): boolean {
  return origin === "operator";
}

/**
 * Pure. Whether a turn is POSITIVELY inside this installation: its origin, as the runtime resolved it, is the
 * operator's, and its records read. The operator's origin is the only inside one: it is stamped at the operator's own
 * doors (`resolveEntryOrigin`), copied onto every message an inside turn sends another session
 * (`turnProvenanceStamp`), written on every session and job an inside turn starts, and inherited by a system entry
 * only from a turn the row RECORDS as inside. A turn of this installation's own agents therefore carries it whatever
 * woke it, as long as nothing outside is on its chain. Everything else is outside: a contact, another instance, a
 * hook or an API client arriving directly, a scheduled job that records no inside maker, a turn with no origin, and a
 * turn whose records would not read, and a system entry whose origin only its chat's door gave (`doorDefault`).
 */
export function turnIsInside(turn: TurnOrigin): boolean {
  return (
    turn.unreadable !== true &&
    turn.doorDefault !== true &&
    turn.unverifiedReason === undefined &&
    turn.origin === "operator"
  );
}

/** The facts a door knows about a message entering a session, as a run receives them. */
export type MessageEntryFacts = {
  /** The kind of input, from its provenance. */
  provenanceKind?: "external_user" | "inter_session" | "internal_system" | "remote_peer";
  /** An app's surface on the OpenAI-compatible API, when it came that way. */
  httpApi?: boolean;
  /** What started the run (`cron` for a scheduled job). */
  trigger?: string;
  /** The owner-authority resolver's verdict and the arm that made it. */
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  /** A phone call's turn. */
  telephonyTurn?: boolean;
  /** The channel is an external messaging channel (not the dashboard, not internal). */
  externalChannel?: boolean;
  /**
   * The chat's kind as its session key says it (`deriveSessionChatType`): a channel message is a `direct` contact only
   * in a chat the key names direct, a `group` one in a group or channel chat, and of unknown kind (`contact`) otherwise.
   */
  chatType?: SessionKeyChatType;
};

/**
 * Pure. The origin of a message entering at a door, from that door's facts.
 * Only for a message that did not come from another session: a message one
 * session sends another carries its sender's stamp, and is never judged here.
 */
export function resolveEntryOrigin(facts: MessageEntryFacts): MessageOrigin {
  if (facts.provenanceKind === "remote_peer") {
    // The operator's own harness, under a live owner switch, acts as the operator.
    return facts.ownerAuthoritySource === "delegated" ? "operator" : "remote";
  }
  if (facts.httpApi) {
    return "api";
  }
  if (facts.trigger === "cron") {
    return "cron";
  }
  // A phone call is outside, the operator's own number included (T-inside-rule, item 26; Frank, 24 Nov 08:47): caller
  // ID routes a call, it does not authenticate. The call's owner authority (`senderIsOwner`) still gates owner-only
  // tools.
  if (facts.telephonyTurn) {
    return "phone";
  }
  if (facts.senderIsOwner === true && facts.ownerAuthoritySource && facts.ownerAuthoritySource !== "none") {
    return "operator";
  }
  if (facts.externalChannel) {
    return channelContactOrigin(facts.chatType);
  }
  return "api";
}

/** A channel message's contact, by its chat's kind: a direct contact only where the key names the chat direct. */
function channelContactOrigin(chatType: SessionKeyChatType | undefined): MessageOrigin {
  if (chatType === "direct") {
    return "direct";
  }
  return chatType === "group" || chatType === "channel" ? "group" : "contact";
}

/**
 * Pure. The origin of the runtime's own entry (a timer, a notice, a
 * continuation) in a session that records none: the session's, as its door
 * shows it. A stranger's channel or phone chat is theirs; any other chat is
 * this installation's own, the operator's. Never inside for the inside rule
 * (`TurnOrigin.doorDefault`).
 */
function systemEntryOrigin(facts: MessageEntryFacts): MessageOrigin {
  if (facts.senderIsOwner === true) {
    return "operator";
  }
  if (facts.telephonyTurn === true) {
    return "phone";
  }
  return facts.externalChannel === true ? channelContactOrigin(facts.chatType) : "operator";
}

/** What a run knows about where its turn came from. */
export type TurnOriginFacts = {
  /**
   * The origin the session was started with, from its row (a helper or a
   * teammate's session), and of the job it works for. A session that descends
   * from an outside turn stays outside, whatever starts its later turns.
   */
  sessionOrigin?: MessageOrigin;
  jobOrigin?: MessageOrigin;
  /** The session or job record could not be read: nothing can show the turn is inside. */
  unreadable?: boolean;
  /** The stamp the message that starts this turn carries, if it has one. */
  messageOrigin?: MessageOrigin;
  /** The message came from another session. */
  fromAnotherSession: boolean;
  /** The runtime's own entry in this session: a timer, a notice, a continuation. */
  systemEntry: boolean;
  /**
   * A system entry an earlier turn scheduled to fire later (a timer's
   * callback), which carries that turn's origin. One without it is outside.
   */
  scheduledEntry?: boolean;
  /**
   * A turnless step on the session (heartbeat, exec-event, maintenance, or
   * internal_system with no turn of its own): takes the session's own origin
   * (`sessionOrigin`, already narrowed by `jobOrigin`), never `lastTurnOrigin`
   * and never `doorDefault` (Design Gate item 2).
   */
  turnlessSessionStep?: boolean;
  /** The origin of the session's last turn, for a system entry that carries none. */
  lastTurnOrigin?: MessageOrigin;
  /**
   * The session has a last turn on record, whether or not it had an origin. A system entry after a turn with none
   * continues that turn, so it has none either: it is never given the door's origin in its place.
   */
  lastTurnRecorded?: boolean;
  /**
   * The session was started by an agent (a helper, a teammate's session, a coding harness), so its door says nothing of
   * the operator: a system entry in it with nothing recorded is outside.
   */
  agentStartedSession?: boolean;
  entry: MessageEntryFacts;
};

/** Why a post-restart turn-start check could not verify the row's recorded turn origin (fails closed). */
export type TurnOriginUnverifiedReason =
  | "turn-start-scan-cap"
  | "unreadable-transcript"
  | "turn-start-mismatch"
  | "no-turn-start";

/**
 * A turn's origin, and whether it reached this session from elsewhere: from
 * another session, or with the session or job it works for. `origin`
 * undefined is a turn nothing stamped, which is outside.
 */
export type TurnOrigin = {
  origin?: MessageOrigin;
  passedOn: boolean;
  /** The scheduled jobs the turn descends from, by id (`sessions/turn-scheduled-jobs.ts`); absent for none. */
  scheduledJobs?: readonly string[];
  /** And by id, the maker the runtime stamped on each as it fired; absent for a job an older build carried. */
  scheduledJobMakers?: ScheduledJobMakers;
  /**
   * Of `scheduledJobs`, those the turn only received in the message that woke it (`isReceivedSessionMessage`): they
   * judge this turn, and nothing it sends, starts or records carries them on (`scheduledJobsStamp`; A-1125-28).
   */
  receivedScheduledJobs?: readonly string[];
  /** An agent in another session wrote the message that started the turn (`isOtherAgentsMessage`). Never passed on. */
  fromOtherAgent?: true;
  /** The session or job record would not read, so nothing can show the turn is inside. */
  unreadable?: true;
  /**
   * Its origin is its session's door's, given to a system entry in a chat that records no turn and no origin
   * (`systemEntryOrigin`): no turn or row recorded it. Pins and the tools offered read the origin as before; the
   * inside rule (`turnIsInside`) refuses a turn so marked.
   */
  doorDefault?: true;
  /**
   * Its origin is the operator's, but its session may not pass an inside origin on: the operator's own message in a
   * group or channel chat, or written into a contact's chat (`withSessionPassOnMark`,
   * `agents/tools/policy/inside-session.ts`). The turn is judged as before, its session refused by the inside rule;
   * what it sends, starts or schedules carries no inside origin (`turnProvenanceStamp`).
   */
  sessionRefused?: true;
  /**
   * Why a post-restart continuation could not verify its turn start against the transcript (`turn-start-transcript.ts`):
   * kept on the refused turn so the refusal names the real reason instead of blaming an upstream turn.
   */
  unverifiedReason?: TurnOriginUnverifiedReason;
  /**
   * A phone call from the operator's own number (`telephonyTurn === true && senderIsOwner === true` at the door).
   * Keeps `origin: "phone"` so `turnIsInside` stays false and the paired computer and coding harnesses stay refused
   * (Frank, 24 Nov 2026), while letting the outside-turn dispatch gate preserve owner tools on the call. Never copied
   * by `turnProvenanceStamp`.
   */
  ownerPhoneTurn?: true;
  /**
   * Owner authority is withheld for this turn even if its session carries `ownerAuthority: true` (e.g. a waking
   * harness notice `acp-progress`, or a timer/scheduled job created from such a turn). The turn stays inside for
   * ordinary inside tools while never granting owner-only rights. Copied by `turnProvenanceStamp` and kept by
   * `narrowStatedOrigin` so an `inter_session` or system-input hop cannot regain owner authority.
   */
  ownerAuthorityWithheld?: true;
  /**
   * Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID for
   * a `hook` ingress turn (T-1210). Checked alongside the stored ingress row
   * against per-agent `trustedRelayHooks`. Never copied by `turnProvenanceStamp`.
   */
  hookSourceId?: string;
};

/**
 * Pure. What a message one session sends another carries of the sending
 * turn: its origin and the scheduled jobs it descends from with their maker
 * stamps, copied, never recomputed. Every send that stamps a message from its
 * sending turn spreads this, so none is dropped on the way.
 *
 * A turn the inside rule refuses for its marks (`unreadable`, `doorDefault`, `unverifiedReason`), or whose session may
 * not pass an inside origin on (`sessionRefused`), passes on no inside or scheduled (`cron`) origin: the message
 * carries none, which is outside, so an unknown or session-refused turn never becomes inside one hop on. Any other
 * outside origin is kept.
 */
export function turnProvenanceStamp(
  turn: TurnOrigin | undefined,
): { origin?: MessageOrigin; ownerAuthorityWithheld?: true } & ScheduledJobsStamp {
  const unproven =
    turn?.unreadable === true ||
    turn?.doorDefault === true ||
    turn?.sessionRefused === true ||
    turn?.unverifiedReason !== undefined;
  const origin = unproven && (isInsideOrigin(turn?.origin) || turn?.origin === "cron") ? undefined : turn?.origin;
  return {
    ...originStamp(origin),
    ...scheduledJobsStamp(turn),
    ...(turn?.ownerAuthorityWithheld === true ? { ownerAuthorityWithheld: true as const } : {}),
  };
}

/**
 * Pure. The origin of a turn.
 *
 * The session's and the job's outside origin come first: work started by an
 * outside turn stays that turn's. Then the message's own stamp, set where it
 * entered. A message from another session without one is outside. The
 * runtime's own entry with no stamp continues the session's last turn and
 * takes its origin; a callback scheduled with no stamp is outside, and an
 * entry in a session with no recorded turn is the session's, by its door.
 * Anything else is a message entering here, judged by its door.
 */
export function resolveTurnOrigin(facts: TurnOriginFacts): TurnOrigin {
  if (facts.unreadable) {
    return { passedOn: true };
  }
  const inherited = [facts.sessionOrigin, facts.jobOrigin].filter(
    (origin): origin is MessageOrigin => origin !== undefined && origin !== "operator",
  );
  if (inherited.length > 0) {
    const held = inherited.reduce((a, b) => moreOutsideOrigin(a, b) ?? "contact");
    // A direct contact's work stays direct only while what reaches it is theirs or the operator's: a group member's
    // message relayed into it is not (A-1127-14 review F1).
    return {
      origin:
        held === "direct"
          ? heldOutsideOrigin(
              held,
              resolveTurnOrigin({ ...facts, sessionOrigin: undefined, jobOrigin: undefined }).origin,
            )
          : held,
      passedOn: true,
    };
  }
  if (facts.messageOrigin !== undefined) {
    return { origin: facts.messageOrigin, passedOn: facts.fromAnotherSession };
  }
  if (facts.fromAnotherSession) {
    return { passedOn: true };
  }
  if (facts.turnlessSessionStep) {
    if (facts.sessionOrigin !== undefined) {
      return { origin: facts.sessionOrigin, passedOn: false };
    }
    return { passedOn: true };
  }
  if (facts.systemEntry) {
    if (facts.scheduledEntry) {
      return { passedOn: true };
    }
    // It continues the session's last turn, and takes only an origin a turn or the row recorded: never the door's in
    // place of none (P1, 24 Nov 2026). A last turn with no origin leaves it with none, and so does a session an agent
    // started that records nothing.
    if (facts.lastTurnOrigin !== undefined) {
      return { origin: facts.lastTurnOrigin, passedOn: false };
    }
    if (facts.lastTurnRecorded === true) {
      return { passedOn: true };
    }
    if (facts.sessionOrigin !== undefined) {
      return { origin: facts.sessionOrigin, passedOn: false };
    }
    if (facts.agentStartedSession === true) {
      return { passedOn: true };
    }
    return { origin: systemEntryOrigin(facts.entry), passedOn: false, doorDefault: true };
  }
  const origin = resolveEntryOrigin(facts.entry);
  return {
    origin,
    passedOn: false,
    ...(origin === "phone" && facts.entry.telephonyTurn === true && facts.entry.senderIsOwner === true
      ? { ownerPhoneTurn: true as const }
      : {}),
  };
}

/**
 * How far outside an origin is, for choosing between two: the operator's, then this instance's own hooks, scheduled
 * jobs and API clients, then a direct contact, then another instance, a group member, a contact of unknown kind and
 * a caller, then no origin at all. Every step is its own rank, so a merge never depends on which side came first: a
 * group, a contact or a caller merged with another instance stays theirs, never `remote` (which the share rule reads as
 * the operator's own when it is exact and not passed on, A-1127-14 review F3).
 */
const OUTSIDE_RANK: Record<MessageOrigin, number> = {
  operator: 0,
  hook: 1,
  cron: 1,
  api: 1,
  // A direct contact is the one outside person a relay may be taken over for (A-1127-14), so every other person
  // outside ranks further out: merging the two keeps theirs.
  direct: 2,
  remote: 3,
  group: 4,
  contact: 5,
  phone: 6,
  // Furthest out: its turns run the shortest tool list (`outside-turn-gate.ts`), so a merge keeps that list.
  trusted: 7,
};

function outsideRank(origin: MessageOrigin | undefined): number {
  return origin === undefined ? 8 : OUTSIDE_RANK[origin];
}

/**
 * Pure. The more outside of two origins; the first when they rank alike. A direct contact merged with anything else
 * that is not the operator's and not direct (a hook, a job, an API client, another instance) is a contact of unknown
 * kind: still outside, and never `direct`, since a direct contact's own message was not all the work held (A-1127-14
 * review F1). Ranking direct below those instead would make them further out than a contact, which the share rule,
 * reading hook, cron and api as inside, would not keep.
 */
export function moreOutsideOrigin(
  first: MessageOrigin | undefined,
  second: MessageOrigin | undefined,
): MessageOrigin | undefined {
  const other = first === "direct" ? second : second === "direct" ? first : undefined;
  // Those that rank at or below a direct contact, or would leave the merge on `remote`: a group, an unknown kind or a
  // caller already ranks further out and is kept as it is.
  if (other === "hook" || other === "cron" || other === "api" || other === "remote") {
    return "contact";
  }
  return outsideRank(second) > outsideRank(first) ? second : first;
}

/**
 * Pure. The origin of outside work `held` (a session's, a job's, a flow's maker) when more work reaches it: `held`,
 * except that a direct contact's stays `direct` only while what reaches it is a direct contact's or the operator's.
 * Anything else (a group, a caller, a hook, no origin at all) leaves it outside and never direct: the more outside of
 * the two, or a contact of unknown kind (A-1127-14 review F1).
 */
export function heldOutsideOrigin(held: MessageOrigin, added: MessageOrigin | null | undefined): MessageOrigin {
  if (held !== "direct") {
    return held;
  }
  return added === undefined || added === null ? "contact" : (moreOutsideOrigin(held, added) ?? "contact");
}

/**
 * Pure. A turn origin a caller states, never wider than the one the runtime
 * holds for the same turn: the more outside of the two. A caller may narrow
 * an origin; it cannot widen one.
 */
export function narrowStatedOrigin(stated: TurnOrigin, held: TurnOrigin): TurnOrigin {
  return {
    ...originStamp(moreOutsideOrigin(stated.origin, held.origin)),
    passedOn: stated.passedOn || held.passedOn,
    // A marker that narrows is kept from either side: a caller cannot drop the runtime's.
    ...(stated.doorDefault || held.doorDefault ? { doorDefault: true as const } : {}),
    ...(stated.sessionRefused || held.sessionRefused ? { sessionRefused: true as const } : {}),
    ...(stated.unreadable || held.unreadable ? { unreadable: true as const } : {}),
    ...(stated.ownerAuthorityWithheld || held.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
    ...((held.unverifiedReason ?? stated.unverifiedReason)
      ? { unverifiedReason: held.unverifiedReason ?? stated.unverifiedReason }
      : {}),
    // Both lists: a job either names is one whose maker is judged, by a stamp only where both agree on it.
    ...mergeScheduledJobsCarriers(stated, held),
    // And a job the held origin only received stays received, so nothing the turn passes on carries it (A-1125-28).
    // Only the held side's list: a stated one could mark a held job received and drop it from what the turn passes
    // on, which narrows nothing (the delta look of #282, P3).
    ...(held.receivedScheduledJobs?.length ? { receivedScheduledJobs: [...held.receivedScheduledJobs] } : {}),
  };
}

/**
 * Pure. The origin a session or job a turn starts records: the turn's, which
 * already carries its own session's and job's. A turn with no origin records
 * none: it is outside for its own turn only, and the work it starts is judged
 * by the messages that start each of its turns (a message with no origin
 * among them, outside too). A turn the inside rule refuses for its marks records no inside origin, as it stamps none
 * (`turnProvenanceStamp`).
 */
export function originToRecord(startingTurn: TurnOrigin): MessageOrigin | undefined {
  return turnProvenanceStamp(startingTurn).origin;
}

/**
 * Pure. Whether a typed system entry carries its own origin rather than continuing the receiving session's previous
 * turn: a timer's callback, a session-end notice, a harness notice or relay (`acp-progress`), a job callback, or a
 * post-roll runtime notice carrying `data.originRecorded` (`run-result`, `wait-ended`, `open-wait`,
 * `scheduled-task-alert`, `operator-request`, `permission-request`). Shared by idle turn resolution
 * (`agents/turn-origin.ts`) and mid-turn steering (`agents/steering.ts`) so a stampless self-originating notice never
 * falls back to or joins an operator turn.
 */
export function isSelfOriginatingSystemEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) {
    return false;
  }
  const type = (entry as { type?: unknown }).type;
  if (
    type === "timer-callback" ||
    type === "session-end" ||
    type === "acp-progress" ||
    type === "job-completion" ||
    type === "job-cancelled" ||
    type === "job-cancelled-stop"
  ) {
    return true;
  }
  if (
    type === "run-result" ||
    type === "wait-ended" ||
    type === "open-wait" ||
    type === "scheduled-task-alert" ||
    type === "operator-request" ||
    type === "permission-request"
  ) {
    const data = (entry as { data?: unknown }).data;
    return typeof data === "object" && data !== null && (data as { originRecorded?: unknown }).originRecorded === true;
  }
  return false;
}

/**
 * Pure. Whether a system entry tells a chat of a coding harness's own work, so even an inside stamp never lets it join
 * a running turn: a harness notice (`acp-progress`), a `wait-ended` notice for a harness's turn end
 * (`gateway/wait-wakes.ts`), or an `open-wait` notice carrying a harness's wait (`gateway/open-wait-check.ts`,
 * `gateway/stale-wait-sweep.ts`), which their senders mark with `ownerAuthorityWithheld: true`. Any other `wait-ended`
 * or `open-wait` notice, and a marked timer callback, joins as before.
 */
export function isHarnessWorkNotice(entry: { type?: unknown; data?: unknown } | undefined): boolean {
  if (entry?.type === "acp-progress") {
    return true;
  }
  return (
    (entry?.type === "wait-ended" || entry?.type === "open-wait") &&
    (entry.data as { ownerAuthorityWithheld?: unknown } | null | undefined)?.ownerAuthorityWithheld === true
  );
}

/**
 * Pure. Whether a system turn must withhold owner authority even when the receiving session carries `ownerAuthority`:
 * true for waking harness notices (`acp-progress`) and for any system entry marked `data.ownerAuthorityWithheld: true`
 * (such as a timer callback set from a harness-notice turn, a wait that ended on a harness's turn end, or an
 * `open-wait` notice carrying a harness's wait). Session-end notices stay unaffected.
 */
export function isOwnerAuthorityWithheldSystemInput(params: {
  inputProvenance?: { kind?: unknown; sourceTool?: unknown; ownerAuthorityWithheld?: unknown };
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
}): boolean {
  if (params.inputProvenance?.ownerAuthorityWithheld === true) {
    return true;
  }
  if (params.inputProvenance?.kind === "internal_system" && params.inputProvenance.sourceTool === "acp-progress") {
    return true;
  }
  const entries = [
    ...(params.inputSystemEntry !== undefined ? [params.inputSystemEntry] : []),
    ...(params.inputSystemEntries ?? []),
  ];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as { type?: unknown; data?: unknown };
    if (record.type === "acp-progress") {
      return true;
    }
    if (
      typeof record.data === "object" &&
      record.data !== null &&
      (record.data as { ownerAuthorityWithheld?: unknown }).ownerAuthorityWithheld === true
    ) {
      return true;
    }
  }
  return false;
}
