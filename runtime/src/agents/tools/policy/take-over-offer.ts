import { readJobOriginForSession } from "../../../jobs/store/job-origin.js";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import { readSessionStart } from "../../../sessions/session-origin.js";
import { chatIsHosted, insideSessionPassesOn, isSharedChatKey } from "./inside-session.js";
import { resolveOperatorDeviceDenial } from "./operator-devices.js";

/**
 * Whether an inside agent may take one call over as its own work (Frank, 27 Nov 2026 01:05, T-f86d570f6129): a
 * harness send (`harness-permissions/take-over.ts`), and with PR 2 a call on the operator's paired computer or
 * browser, refused by the inside rule for the turn's outside label alone.
 *
 * Here, beside the inside rule it reads, rather than in `harness-permissions/`: exec, the browser tool and `nodes`
 * will ask it, and importing that folder's index would pull its whole graph into exec's path (the plugin
 * import-graph budget, `plugin-sdk/plugin-graph-budget.test.ts`). `harness-permissions/take-over.ts` imports it
 * from here.
 */

/**
 * On, for a contact's own direct message only (Frank, 27 Nov 2026 12:15, A-1127-14; decision
 * D-1127-take-on-sources-and-device-reach): after a relay, an inside agent may take on work whose outside source was a
 * contact writing in their own direct chat with this installation (origin `direct`, which A-1127-14 (a) carries through
 * every hand-on). A group member, a caller, a hosted chat, a public or sandboxed visitor, another instance, a hook, and
 * a contact of unknown kind (`contact`, every record from before (a)) never can. Harness sends only: a call on the
 * operator's paired computer or browser has its own rule (A-1127-14 (c)) and is not offered here.
 */
export const TAKE_OVER_OFFER_ENABLED = true;

/**
 * Whether a session started inside, as its row shows: not one an outside turn started, nor one working for a job an
 * outside turn made. Either is that party's work, whatever it does later. Asked of the session taking work on, and of
 * the session that made each job a harness send's turn carries (`harness-permissions/take-over.ts`). Throws as the
 * stores throw.
 *
 * A session with no row shows nothing of how it started (a maker purged or reaped while its job still fires), and is
 * not inside. One an agent created records the origin of the turn that started it, and only the operator's is inside:
 * with none it is never the operator's (`originOfSessionRow`, PR #205 round 2; a spawn from a turn with no origin
 * writes such a row). Only a chat the operator opened (a main or dashboard chat) records none and is inside
 * (851009eb's re-read of #572).
 */
export function sessionStartedInside(sessionKey: string): boolean {
  const start = readSessionStart(sessionKey);
  if (!start.exists) {
    return false;
  }
  if (start.agentCreated ? start.origin !== "operator" : start.origin !== undefined && start.origin !== "operator") {
    return false;
  }
  const job = readJobOriginForSession(sessionKey);
  return job === undefined || job === "operator";
}

/** The refusals of the inside rule that come from the turn's outside label alone, which an agent may take over. */
const TAKE_OVER_DENIALS: ReadonlySet<string> = new Set(["passed-on", "channel-stranger"]);

/** Who asks whether one call may be taken on: the turn's session, agent and origin. */
export type TakeOnSender = {
  sessionKey: string;
  sandboxed: boolean;
  origin: TurnOrigin;
  agentId?: string;
  harnessMessage?: boolean;
  telephonyTurn?: boolean;
  /** The session that started this one, as the turn states it, read with the stored rows. */
  spawnedBy?: string | null;
};

/**
 * Whether a harness send refused for the turn's outside label alone may be offered the take-over: on, for a harness
 * send, where `outsideLabelTakeOnAllowed` holds. Not the whole answer: `harnessTakeOverAvailable` adds the harness
 * door's own rules, the job rule among them, and is what a send asks.
 */
export function outsideLabelTakeOverOffered(sender: TakeOnSender): boolean {
  return TAKE_OVER_OFFER_ENABLED && sender.harnessMessage === true && outsideLabelTakeOnAllowed(sender);
}

/**
 * The rule itself, with no switch and for any call: a harness send asks it through `outsideLabelTakeOverOffered`, a
 * device call (A-1127-14 (c)) behind its own switch. Pure but for the session reads of the inside rule. Whether this
 * turn's work came from a contact's own direct message (`direct`) and is refused for its outside label alone, in a
 * session the inside rule lets drive. Never for a sandboxed or public agent, a turn whose records do not show its
 * origin (`unreadable`, `doorDefault`, `sessionRefused`), a hosted chat, a phone turn, or a contact's or group chat;
 * nor for a turn with no origin; nor in a session an outside turn started, one working for a job an outside turn made,
 * or one descended from a group's, contact's or hosted chat (`insideSessionPassesOn`): the whole session is that
 * party's work.
 *
 * A turn that carries a scheduled job is never offered a device call. A harness send from one is allowed here, and
 * `harnessTakeOverAvailable` (`harness-permissions/take-over.ts`) offers it only when the one message it would send as
 * the agent's passes the harness door, whose job rule judges each job by its maker. A session started in an inside
 * timer's turn carries that job on every later turn (the review of lane G, G1), the contact's relayed direct message
 * included, so the blanket refusal never let one be taken on (A-1127-14, live 27 Nov 2026).
 */
export function outsideLabelTakeOnAllowed(sender: TakeOnSender): boolean {
  const { origin } = sender;
  // Only a contact's own direct message may be taken on, never any other kind of outside source (Frank's rule 1).
  if (origin.origin !== "direct") {
    return false;
  }
  if (
    sender.sandboxed ||
    sender.telephonyTurn ||
    origin.unreadable ||
    origin.doorDefault ||
    origin.sessionRefused ||
    // An unknown origin is not an outside label passed on: nothing shows where the turn came from.
    origin.origin === undefined ||
    // A scheduled job: a device call has no job rule of its own here; a harness send's is asked by its caller (above).
    (!sender.harnessMessage && (origin.scheduledJobs?.length ?? 0) > 0)
  ) {
    return false;
  }
  // A session a group's, contact's or hosted chat started, as the turn names its parent.
  const parent = sender.spawnedBy?.trim();
  if (
    chatIsHosted({ sessionKey: sender.sessionKey, spawnedBy: parent }) ||
    (parent && (isSharedChatKey(parent) || !insideSessionPassesOn(parent)))
  ) {
    return false;
  }
  try {
    if (!sessionStartedInside(sender.sessionKey)) {
      return false;
    }
  } catch {
    return false;
  }
  const denial = resolveOperatorDeviceDenial({
    sessionKey: sender.sessionKey,
    ...(sender.agentId ? { agentId: sender.agentId } : {}),
    origin,
    turnAct: true,
    ...(sender.harnessMessage ? { harnessMessage: true } : {}),
    ...(sender.telephonyTurn ? { telephonyTurn: true } : {}),
  });
  // The stricter session half: not a group's, contact's or hosted chat, nor a session descended from one.
  return denial !== undefined && TAKE_OVER_DENIALS.has(denial) && insideSessionPassesOn(sender.sessionKey);
}
