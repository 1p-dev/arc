/**
 * May this turn reach the operator's paired devices? THE one decider.
 *
 * A paired Sidekick computer and a paired browser are the operator's own
 * machines, lent to their own agents. Three surfaces reach them, and all three
 * ask this module: `exec` with `host: "node"` (`bash-tools.exec.ts`), the
 * `nodes` tool (screen, input, files and invoke on a companion), and the
 * `browser` tool when it would work in the person's own browser
 * (`tools/browser-tool.ts`). The Sidekick lines follow the same answer
 * (`prompt/sidekick-lines.ts`). The companion's own access mode is the operator's
 * gate for WHAT an agent may do there; this is the platform's gate for WHO.
 *
 * DENY BY FACT, NOT BY OWNER AUTHORITY. Workers and system entries of the
 * operator's own chats can resolve "not the owner" while doing the operator's
 * work on their computer (a helper the operator's own turn starts carries the
 * owner flag, `agents/helper-owner-authority.ts`, so it keeps the
 * owner-only `nodes` too), so the rule reads where the turn came from: its
 * origin (`sessions/message-origin.ts`), the one stamp the inside-turn rule
 * reads too (`pins/turn-origin-is-operator.ts`), set where the message entered and
 * carried across every session the work passed through. The reasons:
 *
 *   `hosted-chat`      a chat somebody on another instance or on a public link
 *                      started (`a2a/conversation/hosted-turn.ts`), for EVERY
 *                      turn in it, the owner's private ones included: the chat
 *                      carries the other side's words, and a result can be
 *                      sent across. A helper of such a chat inherits it
 *                      through its lineage. A store that will not read answers
 *                      "hosted", so this fails closed. A turn another instance
 *                      started (`remote`) is refused with the same reason.
 *   `not-local-agent`  an agent whose local resource principal is not `local`:
 *                      sandboxed agents (customer-facing, public links,
 *                      visitors) and agents with no principal here at all.
 *   `passed-on`        work an outside turn handed on: a turn whose message
 *                      came from another session with an outside origin, a
 *                      session or job an outside turn started, and a turn with
 *                      no origin at all.
 *   `phone-caller`     a phone call, the operator's own number included.
 *   `channel-stranger` a message from somebody on a channel who is not the
 *                      operator.
 *   `outside-entry`    work a webhook, an API client or a scheduled job with no
 *                      inside maker started.
 *   `harness-session`  a coding harness's own session (it may still ask for
 *                      its own access: `harnessOwnAsk`).
 *   `shared-chat`      a group or channel chat, or a contact's own chat, where
 *                      other people's words are in the turn, the operator's own
 *                      message there included.
 *
 * ONE PREDICATE (Bram's ruling 2 on PR #208): every surface asks the inside
 * rule (`insideTurnDrives`, below), so a turn is never offered a device tool,
 * a Sidekick line, a card or the Trash and then refused when it uses them.
 * Only a turn positively inside this installation passes: hooks, scheduled
 * jobs with no inside maker and API clients no longer do, nor a system entry
 * whose origin only its door gave. What differs between surfaces is only
 * where the turn's origin is read: the run's, or for a question about a
 * session with no turn (a Sidekick announcement) its record's; a call that is
 * the turn's own act (`turnAct`) never reads the record.
 */

import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { type TurnOrigin, type TurnOriginUnverifiedReason, turnIsInside } from "../../../sessions/message-origin.js";

// The origin half of the inside rule; its owner is the origin module.
export { turnIsInside };
import { isAcpSessionKey } from "../../../sessions/session-key-utils.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
import { noticeOriginFor, readRunTurnOrigin } from "../../turn-origin.js";
import type { AnyAgentTool } from "../common.js";
import { PlatformRefusalError } from "../tool-refusal.js";
import {
  chatIsHosted,
  defaultInsideRuleDeps,
  type InsideRuleDeps,
  insideSessionMayDrive,
  insideSessionPassesOn,
  isSharedChatKey,
} from "./inside-session.js";
import type { OperatorDeviceDenial } from "./operator-device-denials.js";

// The session half of the inside rule; its owner is `inside-session.ts`.
export {
  insideSessionMayDrive,
  insideSessionPassesOn,
  type InsideRuleDeps,
  registerChannelChatOwnerCheck,
} from "./inside-session.js";

export {
  isOperatorDeviceDenial,
  OPERATOR_DEVICE_DENIALS,
  type OperatorDeviceDenial,
} from "./operator-device-denials.js";

/** What a turn is, in the facts the decision reads. All server-side. */
export type OperatorDeviceTurn = {
  sessionKey?: string | null;
  /** The run's agent; the session key's when absent. */
  agentId?: string | null;
  /** The parent chat of a helper, when the run knows it before the store does. */
  spawnedBy?: string | null;
  /** The run the turn executes in: its origin is the one that run holds (`agents/turn-origin.ts`). */
  runId?: string | null;
  /** The turn's origin, when the caller holds it already; read in place of the run's. */
  origin?: TurnOrigin;
  /** A phone call's turn: names the refusal for a caller who is not the operator. */
  telephonyTurn?: boolean;
  /**
   * The call is the turn's own act on the computer (exec on a node, a `nodes` action that reaches it, the paired
   * browser, a harness start, send, steer or delivery): its origin is the one given or its run's, never its session's
   * record, and with neither it is refused. Every surface asks the same rule (`insideTurnDrives`); this only says
   * where the turn's origin may be read from.
   */
  turnAct?: boolean;
  /**
   * A coding harness's own session asking the operator for its own access (the `mcp_servers` card for a server that
   * holds a Vault key, `mcp-server/tools/session-mcp-servers.ts`). It passes when its turn is inside and its session's
   * root may pass an inside origin on (`insideSessionPassesOn`); every other harness-session refusal stands.
   */
  harnessOwnAsk?: boolean;
  /**
   * A coding harness's own session messaging another harness (`teammate` send, `harness-permissions/drive.ts`). Workers
   * message each other anywhere (Frank, 25 Nov 2026, 09:48), so it passes on the same terms as `harnessOwnAsk`: an
   * inside turn, in a session whose root may pass an inside origin on. It starts no harness and reaches no computer.
   */
  harnessMessage?: boolean;
};

/**
 * Pure. The reason a turn of this origin may not reach the devices, or undefined when its origin is inside
 * (`turnIsInside`). A turn inside by its origin may still be refused for its session (`insideSessionMayDrive`).
 */
export function deviceDenialForOrigin(turn: TurnOrigin, telephonyTurn?: boolean): OperatorDeviceDenial | undefined {
  if (turnIsInside(turn)) {
    return undefined;
  }
  if (turn.passedOn || turn.origin === undefined || turn.origin === "operator") {
    // Passed on from an outside turn, no origin, or the operator's origin the records do not show (`unreadable`,
    // `doorDefault`).
    return "passed-on";
  }
  if (turn.origin === "remote") {
    return "hosted-chat";
  }
  if (turn.origin === "hook" || turn.origin === "cron" || turn.origin === "api") {
    return "outside-entry";
  }
  return telephonyTurn || turn.origin === "phone" ? "phone-caller" : "channel-stranger";
}

/**
 * A question about a session with no turn named (which chats a Sidekick
 * announcement may reach): answered as a runtime notice to it would be
 * (`noticeOriginFor`, the one reader of a session's latest turn): the more
 * outside of the origin it was started with and its latest turn's, read by
 * turn-start id after a restart. A row that records no origin is outside,
 * whatever its door or owner authority (T-inside-rule, trust 08:18), and so is
 * one whose latest turn had none, or whose store will not read.
 */
function sessionQuestionOrigin(sessionKey: string | undefined): TurnOrigin {
  const origin = noticeOriginFor(sessionKey);
  if (origin === undefined) {
    return { passedOn: true };
  }
  return origin === "operator" ? { origin: "operator", passedOn: false } : { origin, passedOn: true };
}

/**
 * MAY THIS TURN DRIVE CODING HARNESSES AND THE PAIRED COMPUTER? THE one rule (Frank, 24 Nov 2026, 07:31-07:33):
 * the operator, any of this installation's own agents whatever woke the turn, and the scheduled jobs and flows the
 * operator or an inside agent wrote may; work that starts outside may not, however many of the operator's agents it
 * passes through. An unknown origin is outside.
 *
 * Asked by a harness start (`harness-permissions/start.ts`), a send or steer to a harness and the door that delivers
 * it (`harness-permissions/drive.ts`), and exec on the paired computer (`resolveOperatorDeviceDenial` with
 * `turnAct`), and every other device surface through `resolveOperatorDeviceDenial`. Nowhere else decides it.
 */
export function insideTurnDrives(
  params: { sessionKey: string; turn: TurnOrigin },
  deps: InsideRuleDeps = defaultInsideRuleDeps,
): boolean {
  return turnIsInside(params.turn) && insideSessionMayDrive(params.sessionKey, deps);
}

/**
 * Whether this SESSION itself may never reach the operator's paired devices,
 * regardless of which turn is running in it: a hosted chat, a non-local
 * (sandboxed) agent, a coding harness session, or a shared/contact chat.
 *
 * Used when assembling `nodes` (`player-one-tools.ts`) so the tool block stays
 * byte-identical across turns of one session (for example, a teammate turn
 * followed by an operator turn, or a phone call followed by a typed turn),
 * while `withOperatorDeviceCheckAtCall` still enforces the full per-turn
 * inside rule (`resolveOperatorDeviceDenial`) on every call.
 */
export function resolveSessionOperatorDeviceDenial(
  turn: Pick<OperatorDeviceTurn, "sessionKey" | "agentId" | "spawnedBy">,
): OperatorDeviceDenial | undefined {
  const sessionKey = turn.sessionKey?.trim() || undefined;
  if (chatIsHosted(turn)) {
    return "hosted-chat";
  }
  const agentId = turn.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) !== "local") {
    return "not-local-agent";
  }
  if (sessionKey && !insideSessionMayDrive(sessionKey)) {
    return sessionDenial(sessionKey);
  }
  return undefined;
}

/** Why this turn may not reach the operator's paired devices, or undefined when it may: the inside rule, for every surface. */
export function resolveOperatorDeviceDenial(turn: OperatorDeviceTurn): OperatorDeviceDenial | undefined {
  const sessionKey = turn.sessionKey?.trim() || undefined;
  if (chatIsHosted(turn)) {
    return "hosted-chat";
  }
  const agentId = turn.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) !== "local") {
    return "not-local-agent";
  }
  const runId = turn.runId?.trim();
  if (turn.turnAct !== true && !turn.origin && !runId && !sessionKey) {
    // A tool set built for no session and no run (a tool catalogue) has no turn to judge, and is answered as it was
    // before the stamp. Every call of a device tool is judged again (`withOperatorDeviceCheckAtCall`).
    return undefined;
  }
  // The turn's origin: the one given, else its run's. A turn's own act with neither has nothing that shows it is
  // inside, and is never answered from the session's record, which says nothing of this turn. A question about a
  // session with no turn is answered from its record (`sessionQuestionOrigin`).
  const origin: TurnOrigin =
    turn.origin ??
    (runId ? readRunTurnOrigin(runId) : turn.turnAct === true ? { passedOn: true } : sessionQuestionOrigin(sessionKey));
  if (sessionKey && insideTurnDrives({ sessionKey, turn: origin })) {
    return undefined;
  }
  if (
    (turn.harnessOwnAsk === true || turn.harnessMessage === true) &&
    sessionKey &&
    isAcpSessionKey(sessionKey) &&
    turnIsInside(origin) &&
    insideSessionPassesOn(sessionKey)
  ) {
    return undefined;
  }
  return deviceDenialForOrigin(origin, turn.telephonyTurn) ?? sessionDenial(sessionKey);
}

/** Why a session refuses a turn whose origin is inside (`insideSessionMayDrive`), in the words the refusal gives. */
function sessionDenial(sessionKey: string | undefined): OperatorDeviceDenial {
  if (!sessionKey) {
    return "passed-on";
  }
  if (isAcpSessionKey(sessionKey)) {
    return "harness-session";
  }
  try {
    const shared =
      isSharedChatKey(sessionKey) ||
      defaultInsideRuleDeps.isSharedChat(sessionKey) ||
      defaultInsideRuleDeps.isContactsChat(sessionKey);
    return shared ? "shared-chat" : "not-local-agent";
  } catch {
    return "passed-on";
  }
}

const DENIAL_REASON: Record<OperatorDeviceDenial, string> = {
  "hosted-chat": "this chat was started by somebody outside this instance",
  "not-local-agent": "this agent is sandboxed or has no access to this instance's resources",
  "passed-on": "this work was passed on from a turn that may not use them",
  "phone-caller":
    "this is a phone call, and a phone call never reaches the operator's computers or coding harnesses, their own number included",
  "channel-stranger": "this message came from somebody on a channel who is not the operator",
  "outside-entry":
    "this work came in from outside this installation (a webhook, an API client or a job no inside maker wrote)",
  "harness-session":
    "this is a coding harness's own session, which may message other harnesses through Arc but starts none and reaches none of the operator's computers",
  "shared-chat":
    "this is a group or channel chat, or a contact's own chat, where other people's words are in the turn, the operator's own message there included",
};

const UNVERIFIED_ORIGIN_REASON: Record<TurnOriginUnverifiedReason, string> = {
  "turn-start-scan-cap":
    "the session's latest turn start is further back than the 8 MiB transcript scan cap, so this turn's origin could not be verified",
  "unreadable-transcript": "the session's transcript could not be read, so this turn's origin could not be verified",
  "turn-start-mismatch":
    "the session's recorded turn start does not match its transcript's latest turn, so this turn's origin could not be verified",
  "no-turn-start":
    "the session's latest turn has no verified turn-start record in its transcript, so this turn's origin could not be verified",
};

/**
 * Cleared next-step sentence appended once to refusals whose origin was unverified or unreadable (reasons 1–5), never
 * to genuine outside-origin or door-default refusals (D-1202-turn-origin-refusal-lines-cleared).
 */
export const UNVERIFIED_TURN_ORIGIN_NEXT_STEP =
  "A new turn started by the operator or by a teammate inside this installation can do it.";

/** True when a refusal came from an unverified or unreadable origin (reasons 1–5), not outside work or door-default. */
export function isUnverifiedTurnOrigin(turn?: TurnOrigin): boolean {
  return Boolean(turn && (turn.unverifiedReason || turn.unreadable === true));
}

/** Why a turn is not the operator's, in the words a refusal gives. */
export function describeOperatorDeviceDenial(denial: OperatorDeviceDenial, turn?: TurnOrigin): string {
  if (denial === "passed-on" && turn) {
    if (turn.unverifiedReason) {
      return UNVERIFIED_ORIGIN_REASON[turn.unverifiedReason];
    }
    if (turn.unreadable === true) {
      return "the session or job origin record could not be read";
    }
    if (turn.doorDefault === true) {
      return "this system notice carried no recorded origin, so it took the origin of the chat it arrived in";
    }
  }
  return DENIAL_REASON[denial];
}

/**
 * What the operator can do about it, where there is something: the channel's
 * owner list and the phone line's operator number are how the platform knows
 * them there.
 */
const OPERATOR_HINT: Partial<Record<OperatorDeviceDenial, string>> = {
  "channel-stranger":
    ' If the person may be the operator, tell them: "Add your number to this channel\'s owner list to use your computers from here."',
};

/**
 * The refusal every device surface throws. It names the surface and the reason,
 * says nothing ran, gives the one way on (the operator's own chat), and tells
 * the operator how to be recognised where that is the whole problem.
 */
export function operatorDeviceRefusal(
  denial: OperatorDeviceDenial,
  surface: "computer" | "browser",
  turn?: TurnOrigin,
): string {
  const what = surface === "computer" ? "the operator's paired computer" : "the operator's own browser";
  const nextStep = denial === "passed-on" && isUnverifiedTurnOrigin(turn) ? ` ${UNVERIFIED_TURN_ORIGIN_NEXT_STEP}` : "";
  return (
    `Refused: ${what} is out of reach here because ${describeOperatorDeviceDenial(denial, turn)}. Nothing was run on it. ` +
    "Only the operator's own chats and the helpers they start can use their paired computers and browser; " +
    "do the work on this instance instead, or tell the person to ask the operator." +
    (OPERATOR_HINT[denial] ?? "") +
    nextStep
  );
}

/** The refusal for one turn and surface, or undefined when the turn may proceed. */
export function resolveOperatorDeviceRefusal(
  turn: OperatorDeviceTurn,
  surface: "computer" | "browser",
): string | undefined {
  const denial = resolveOperatorDeviceDenial(turn);
  if (!denial) {
    return undefined;
  }
  const resolvedOrigin = turn.origin ?? (turn.runId ? readRunTurnOrigin(turn.runId) : undefined);
  return operatorDeviceRefusal(denial, surface, resolvedOrigin);
}

/**
 * A device tool that asks this decider again on every call, as exec and the
 * browser do, so a turn cannot call a device tool it was built with once it
 * may not reach the devices. A call that names neither a session nor a run
 * (nor an origin its caller holds) has no turn to judge, and is refused.
 * A call `turnAct` says is the turn's own act on the computer (every `nodes` action but listing nodes and their
 * status) is never answered from the session's record.
 */
export function withOperatorDeviceCheckAtCall(
  turn: OperatorDeviceTurn,
  tool: AnyAgentTool,
  turnAct?: (params: unknown) => boolean,
  /**
   * What the refusal becomes when the turn may take the one call over (`device-take-over.ts`): the refusal to throw,
   * or undefined to go ahead. Given by the caller, so this module does not import the take-over.
   */
  takeOver?: (params: { refusal: string; turn: OperatorDeviceTurn; args: unknown }) => Promise<string | undefined>,
): AnyAgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (...args: Parameters<AnyAgentTool["execute"]>) => {
      const noTurn = !turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin;
      const callTurn = turnAct?.(args[1]) === true ? { ...turn, turnAct: true } : turn;
      const denied = noTurn
        ? operatorDeviceRefusal("passed-on", "computer")
        : resolveOperatorDeviceRefusal(callTurn, "computer");
      const refusal =
        denied && !noTurn && takeOver ? await takeOver({ refusal: denied, turn: callTurn, args: args[1] }) : denied;
      if (refusal) {
        throw new PlatformRefusalError(refusal);
      }
      return await execute.apply(tool, args);
    },
  };
}
