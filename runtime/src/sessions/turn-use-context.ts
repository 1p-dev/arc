/**
 * What a turn is, for the accounts it may use (Use in Arc, T-1206; plan 01 capabilities 3 and 4): whether nobody is
 * watching it (`unattended`), and whether it came from outside this installation (`outside`). Read only from facts the
 * runtime already holds of the turn, its origin (`sessions/message-origin.ts`) and the entry that starts it, never from
 * its words; the inside rule and the agent-use rule read the same facts (`isPersonsOwnChatTurn`), and this is no
 * second parser of them.
 *
 * UNATTENDED: the turn carries a scheduled job's mark (its own, or one it received one hop away, A-1125-28), it was
 * started by a scheduled job, a timer or a heartbeat (`cron` origin or trigger), or it is the runtime's own entry with no
 * person's message in it (a notice, a flow's step, a job's notice). A restart's resume of a person's own turn is that
 * turn, so it is attended.
 *
 * OUTSIDE: the turn's origin is a person outside (`direct`, `group`, `phone`, `contact`), another instance (`remote`),
 * a webhook or an API client arriving directly (`hook`, `api`), or the operator's own message in a chat that may not
 * pass an inside origin on (`sessionRefused`: a group or a contact's chat, a sandboxed or public agent's, one hosted
 * for another). A turn nothing stamped, or whose records would not read, is outside too (Frank, 24 Nov 2026: an
 * unknown origin is outside). A scheduled job of unknown maker (`cron`) is not outside: scheduled work fails open to
 * the operator (Frank, 11 Sep 2026); it is unattended.
 */

import type { InputProvenance } from "./input-provenance.js";
import { type TurnOrigin, isContactOrigin, turnIsInside } from "./message-origin.js";

/** What the delivering door holds of the message that starts the turn, beside the turn's origin. */
export type TurnEntryFacts = {
  inputProvenance?: Pick<InputProvenance, "kind" | "scheduledJobs">;
  /** The runtime's own entries the turn delivers (a notice, a timer's callback), when it is one. */
  systemEntries?: readonly unknown[];
  /**
   * The entries only resume, after a restart, a turn the session's row records as a person's own chat
   * (`SessionAcpMeta.ownChatTurn`): the resume keeps that turn's verdict.
   */
  resumesOwnChatTurn?: true;
  /** What started the run (`RunEmbeddedPiAgentParams.trigger`: "user", "heartbeat", "cron", ...). */
  trigger?: string;
};

/**
 * Whether the turn is nobody's watched work, and whether it came from outside; and, where the run that holds the turn
 * resolved one, the account pool it pays from (`poolId`, the answer of `agents/routing/active-pool.ts`, `"default"`
 * for Default Pool). `poolId` is not a flag: it rides the context so every side call a turn makes (web search, the
 * decision model, embeddings, images, speech) is paid from the chat's own pool, wherever the turn travels (a lane's
 * task, a hand-back to a caller outside the run). Absent means no pool is known, and the call reads Default Pool as it
 * always has.
 */
export type TurnUseContext = { unattended: boolean; outside: boolean; poolId?: string };

/** The kinds of input a person's own message never is: another session's, the runtime's own, another instance's. */
const NOT_A_PERSONS_MESSAGE = new Set<string>(["inter_session", "internal_system", "remote_peer"]);

/** Triggers that start a run nobody asked for in that moment: a scheduled job's run and a heartbeat. */
const UNATTENDED_TRIGGERS = new Set<string>(["cron", "heartbeat"]);

/**
 * Pure. Whether the entry is a message a person typed in this chat, rather than the runtime's own entry (a notice, a
 * timer, a heartbeat), another session's message or another instance's. A restart's resume of a person's own turn
 * counts as that turn.
 */
export function isPersonsTypedEntry(entry: TurnEntryFacts = {}): boolean {
  const kind = entry.inputProvenance?.kind;
  return (
    entry.resumesOwnChatTurn === true ||
    ((entry.systemEntries?.length ?? 0) === 0 && !(kind && NOT_A_PERSONS_MESSAGE.has(kind)))
  );
}

/** Pure. Whether the entry is a message a person typed, whose own turn would be inside (`turnIsInside`). */
export function isPersonsInsideMessage(own: TurnOrigin, entry: TurnEntryFacts = {}): boolean {
  return isPersonsTypedEntry(entry) && turnIsInside(own);
}

/** Pure. Whether the turn, or the message that starts it, carries any scheduled job's mark (one hop, A-1125-28). */
export function turnHasScheduledJobMark(origin: TurnOrigin, entry: TurnEntryFacts = {}): boolean {
  return (
    (origin.scheduledJobs?.length ?? 0) > 0 ||
    (origin.receivedScheduledJobs?.length ?? 0) > 0 ||
    (entry.inputProvenance?.scheduledJobs?.length ?? 0) > 0
  );
}

/** Pure. Whether nobody is watching the turn (see the module comment). */
export function isUnattendedTurn(origin: TurnOrigin, entry: TurnEntryFacts = {}): boolean {
  if (turnHasScheduledJobMark(origin, entry)) {
    return true;
  }
  if (origin.origin === "cron" || (entry.trigger !== undefined && UNATTENDED_TRIGGERS.has(entry.trigger))) {
    return true;
  }
  if (entry.resumesOwnChatTurn === true) {
    return false;
  }
  // The runtime's own entry with no person's message in it.
  return (entry.systemEntries?.length ?? 0) > 0 || entry.inputProvenance?.kind === "internal_system";
}

/** Pure. Whether the turn came from outside this installation (see the module comment). */
export function isOutsideTurn(origin: TurnOrigin): boolean {
  if (origin.unreadable === true || origin.unverifiedReason !== undefined || origin.origin === undefined) {
    return true;
  }
  if (origin.sessionRefused === true) {
    return true;
  }
  const kind = origin.origin;
  return isContactOrigin(kind) || kind === "remote" || kind === "hook" || kind === "api";
}

/** Pure. The turn's context for the account verdict (`AvailabilityQuery.context`). */
export function turnUseContext(origin: TurnOrigin, entry: TurnEntryFacts = {}): TurnUseContext {
  return { unattended: isUnattendedTurn(origin, entry), outside: isOutsideTurn(origin) };
}

/**
 * The context to judge a turn by when nothing about it can be read (a harness's request with no turn held, a compaction
 * asked by a caller that names none): outside, as an unstamped turn is (Frank, 24 Nov 2026). Not unattended: that takes
 * a positive fact (a job's mark, a scheduled run, the runtime's own entry), and a fresh account of a provider whose terms
 * rule out background work would otherwise refuse every such request.
 */
export const UNKNOWN_TURN_USE_CONTEXT: TurnUseContext = Object.freeze({ unattended: false, outside: true });
