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
 *
 * A turn's origin is the stamp of the message that started it, and a message
 * one session sends another carries the stamp of the turn that sent it. So a
 * turn descended from a contact's turn is a contact's, however many sessions
 * the work passed through. Two rules read it and nothing else: whether a turn
 * is from inside this installation (`agents/tools/inside-turn.ts`: pins,
 * compaction settings and the tools offered to an empty decision) and whether
 * it may reach the operator's paired devices
 * (`agents/tools/policy/operator-devices.ts`). A message with no stamp is
 * outside.
 */

import {
  mergeScheduledJobsCarriers,
  type ScheduledJobMakers,
  type ScheduledJobsStamp,
  scheduledJobsStamp,
} from "./turn-scheduled-jobs.js";

export const MESSAGE_ORIGINS = ["operator", "contact", "hook", "cron", "api", "remote"] as const;

export type MessageOrigin = (typeof MESSAGE_ORIGINS)[number];

export function isMessageOrigin(value: unknown): value is MessageOrigin {
  return typeof value === "string" && (MESSAGE_ORIGINS as readonly string[]).includes(value);
}

/** The `origin` field a message's provenance carries, or nothing for an unstamped one. */
export function originStamp(origin: MessageOrigin | undefined): { origin?: MessageOrigin } {
  return origin ? { origin } : {};
}

/** A turn from inside this installation: the operator's, and nothing else. An unstamped turn is outside. */
export function isInsideOrigin(origin: MessageOrigin | undefined): boolean {
  return origin === "operator";
}

/**
 * Whether a turn of this origin may reach the operator's paired devices: the
 * operator's, and this instance's own hooks, scheduled jobs and API clients,
 * which reached them before the stamp existed. A contact, another instance and
 * an unstamped turn may not.
 */
export function originReachesOperatorDevices(origin: MessageOrigin | undefined): boolean {
  return origin === "operator" || origin === "hook" || origin === "cron" || origin === "api";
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
  if (facts.senderIsOwner === true && facts.ownerAuthoritySource && facts.ownerAuthoritySource !== "none") {
    return "operator";
  }
  if (facts.telephonyTurn || facts.externalChannel) {
    return "contact";
  }
  return "api";
}

/**
 * Pure. The origin of the runtime's own entry (a timer, a notice, a
 * continuation) in a session that records none: the session's, as its door
 * shows it. A stranger's channel or phone chat is theirs; any other chat is
 * this installation's own, the operator's.
 */
function systemEntryOrigin(facts: MessageEntryFacts): MessageOrigin {
  const stranger = facts.senderIsOwner !== true && (facts.telephonyTurn === true || facts.externalChannel === true);
  return stranger ? "contact" : "operator";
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
  /** The origin of the session's last turn, for a system entry that carries none. */
  lastTurnOrigin?: MessageOrigin;
  entry: MessageEntryFacts;
};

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
};

/**
 * Pure. What a message one session sends another carries of the sending
 * turn: its origin and the scheduled jobs it descends from with their maker
 * stamps, copied, never recomputed. Every send that stamps a message from its
 * sending turn spreads this, so none is dropped on the way.
 */
export function turnProvenanceStamp(turn: TurnOrigin | undefined): { origin?: MessageOrigin } & ScheduledJobsStamp {
  return { ...originStamp(turn?.origin), ...scheduledJobsStamp(turn) };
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
  for (const inherited of [facts.sessionOrigin, facts.jobOrigin]) {
    if (inherited !== undefined && inherited !== "operator") {
      return { origin: inherited, passedOn: true };
    }
  }
  if (facts.messageOrigin !== undefined) {
    return { origin: facts.messageOrigin, passedOn: facts.fromAnotherSession };
  }
  if (facts.fromAnotherSession) {
    return { passedOn: true };
  }
  if (facts.systemEntry) {
    if (facts.scheduledEntry) {
      return { passedOn: true };
    }
    return { origin: facts.lastTurnOrigin ?? facts.sessionOrigin ?? systemEntryOrigin(facts.entry), passedOn: false };
  }
  return { origin: resolveEntryOrigin(facts.entry), passedOn: false };
}

/**
 * How far outside an origin is, for choosing between two: the operator's,
 * then this instance's own hooks, scheduled jobs and API clients, then a
 * contact or another instance, then no origin at all.
 */
function outsideRank(origin: MessageOrigin | undefined): number {
  if (origin === "operator") {
    return 0;
  }
  if (origin === "hook" || origin === "cron" || origin === "api") {
    return 1;
  }
  return origin === undefined ? 3 : 2;
}

/** Pure. The more outside of two origins; the first when they rank alike. */
export function moreOutsideOrigin(
  first: MessageOrigin | undefined,
  second: MessageOrigin | undefined,
): MessageOrigin | undefined {
  return outsideRank(second) > outsideRank(first) ? second : first;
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
    // Both lists: a job either names is one whose maker is judged, by a stamp only where both agree on it.
    ...mergeScheduledJobsCarriers(stated, held),
  };
}

/**
 * Pure. The origin a session or job a turn starts records: the turn's, which
 * already carries its own session's and job's. A turn with no origin records
 * none: it is outside for its own turn only, and the work it starts is judged
 * by the messages that start each of its turns (a message with no origin
 * among them, outside too).
 */
export function originToRecord(startingTurn: TurnOrigin): MessageOrigin | undefined {
  return startingTurn.origin;
}
