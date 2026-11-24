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
 * DENY BY FACT, NOT BY OWNER AUTHORITY. Helpers, workers and system entries of
 * the operator's own chats resolve "not the owner" while doing the operator's
 * work on their computer, so the rule reads where the turn came from: its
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

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { type TurnOrigin, turnIsInside } from "../../../sessions/message-origin.js";

// The origin half of the inside rule; its owner is the origin module.
export { turnIsInside };
import { type ExternalDirectChat, externalDirectChatOf } from "../../../sessions/external-direct-chat.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import { deriveSessionChatType, isAcpSessionKey, isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import { readSessionSharedChat } from "../../../sessions/session-origin.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
import { noticeOriginFor, readRunTurnOrigin } from "../../turn-origin.js";
import type { AnyAgentTool } from "../common.js";
import { PlatformRefusalError } from "../tool-refusal.js";
import type { OperatorDeviceDenial } from "./operator-device-denials.js";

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
};

/** Is this chat, or the chat a helper was started from, hosted for somebody else? */
function chatIsHosted(turn: OperatorDeviceTurn): boolean {
  const sessionKey = turn.sessionKey?.trim();
  if (sessionKey && resolveA2aHostedTurn(sessionKey)) {
    return true;
  }
  const spawnedBy = turn.spawnedBy?.trim();
  if (spawnedBy && resolveA2aHostedTurn(spawnedBy)) {
    return true;
  }
  if (sessionKey && isSubagentSessionKey(sessionKey)) {
    const root = resolveRootSessionKey(sessionKey);
    return Boolean(root && root !== sessionKey && resolveA2aHostedTurn(root));
  }
  return false;
}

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
  return telephonyTurn ? "phone-caller" : "channel-stranger";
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

/** A key that names a group or channel chat (`deriveSessionChatType`). */
function isSharedChatKey(sessionKey: string): boolean {
  const chatType = deriveSessionChatType(sessionKey);
  return chatType === "group" || chatType === "channel";
}

/**
 * Whether a channel's direct chat is with the operator, by that channel's owner list. It needs the channel plugins
 * loaded, so the gateway registers it as it starts (`registerChannelChatOwnerCheck`); until then every external direct
 * chat counts as a contact's.
 */
type ChannelChatOwnerCheck = (chat: ExternalDirectChat) => boolean;
let channelChatOwnerCheck: ChannelChatOwnerCheck | undefined;

/** Registered once by the gateway, with the channel plugins loaded (`gateway/server.impl.ts`). */
export function registerChannelChatOwnerCheck(check: ChannelChatOwnerCheck): void {
  channelChatOwnerCheck = check;
}

/**
 * A contact's own chat: an external channel's direct chat whose peer is not the operator by the channel's owner list.
 * Its turns never drive harnesses or the paired computer, even one the operator writes from the dashboard: the chat
 * is the contact's, and their words are in its context (Frank's rule, 24 Nov 2026: outside carries through).
 */
function isContactsChat(sessionKey: string): boolean {
  const chat = externalDirectChatOf(sessionKey);
  if (!chat) {
    return false;
  }
  return channelChatOwnerCheck?.(chat) !== true;
}

/** What the inside rule reads beyond the turn, given so a test can state it. Each may throw: a throw refuses. */
export type InsideRuleDeps = {
  isHosted: (sessionKey: string) => boolean;
  isLocalAgent: (agentId: string) => boolean;
  /** A group or channel chat by its row (`readSessionSharedChat`): it has senders besides the operator. */
  isSharedChat: (sessionKey: string) => boolean;
  /** A contact's own chat (`isContactsChat`). */
  isContactsChat: (sessionKey: string) => boolean;
};

const defaultInsideRuleDeps: InsideRuleDeps = {
  isHosted: (sessionKey) => chatIsHosted({ sessionKey }),
  isLocalAgent: (agentId) => resolveAgentLocalResourcePrincipal(agentId) === "local",
  isSharedChat: readSessionSharedChat,
  isContactsChat,
};

/**
 * Whether a session may use what the inside rule guards, apart from its turn: a chat of this instance (not hosted
 * for another, nor descended from one), of an agent that is local (not sandboxed, not public), not a group or
 * channel chat, where other people write, and not a contact's own channel chat (`isContactsChat`), nor descended from
 * either. A coding harness's own session gets nothing from
 * it: a harness does not start harnesses or reach the paired computer through Arc. A store that throws refuses.
 */
export function insideSessionMayDrive(sessionKey: string, deps: InsideRuleDeps = defaultInsideRuleDeps): boolean {
  const key = sessionKey.trim();
  if (!key || isAcpSessionKey(key)) {
    return false;
  }
  try {
    const root = isSubagentSessionKey(key) ? resolveRootSessionKey(key) : undefined;
    const chats = root && root !== key ? [key, root] : [key];
    return chats.every(
      (chat) =>
        !deps.isHosted(chat) &&
        deps.isLocalAgent(resolveAgentIdFromSessionKey(chat)) &&
        !isSharedChatKey(chat) &&
        !deps.isSharedChat(chat) &&
        !deps.isContactsChat(chat),
    );
  } catch {
    return false;
  }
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

/** Why this turn may not reach the operator's paired devices, or undefined when it may: the inside rule, for every surface. */
export function resolveOperatorDeviceDenial(turn: OperatorDeviceTurn): OperatorDeviceDenial | undefined {
  const sessionKey = turn.sessionKey?.trim() || undefined;
  if (chatIsHosted(turn)) {
    return "hosted-chat";
  }
  const agentId = turn.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && resolveAgentLocalResourcePrincipal(agentId) !== "local") {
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
  return deviceDenialForOrigin(origin, turn.telephonyTurn) ?? sessionDenial(sessionKey);
}

/** Why a session refuses a turn whose origin is inside (`insideSessionMayDrive`), in the words the refusal gives. */
function sessionDenial(sessionKey: string | undefined): OperatorDeviceDenial {
  if (!sessionKey) {
    return "passed-on";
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
  "shared-chat":
    "this is a group or channel chat, or a contact's own chat, where other people's words are in the turn, the operator's own message there included",
};

/** Why a turn is not the operator's, in the words a refusal gives. */
export function describeOperatorDeviceDenial(denial: OperatorDeviceDenial): string {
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
export function operatorDeviceRefusal(denial: OperatorDeviceDenial, surface: "computer" | "browser"): string {
  const what = surface === "computer" ? "the operator's paired computer" : "the operator's own browser";
  return (
    `Refused: ${what} is out of reach here because ${DENIAL_REASON[denial]}. Nothing was run on it. ` +
    "Only the operator's own chats and the helpers they start can use their paired computers and browser; " +
    "do the work on this instance instead, or tell the person to ask the operator." +
    (OPERATOR_HINT[denial] ?? "")
  );
}

/** The refusal for one turn and surface, or undefined when the turn may proceed. */
export function resolveOperatorDeviceRefusal(
  turn: OperatorDeviceTurn,
  surface: "computer" | "browser",
): string | undefined {
  const denial = resolveOperatorDeviceDenial(turn);
  return denial ? operatorDeviceRefusal(denial, surface) : undefined;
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
): AnyAgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (...args: Parameters<AnyAgentTool["execute"]>) => {
      const noTurn = !turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin;
      const callTurn = turnAct?.(args[1]) === true ? { ...turn, turnAct: true } : turn;
      const refusal = noTurn
        ? operatorDeviceRefusal("passed-on", "computer")
        : resolveOperatorDeviceRefusal(callTurn, "computer");
      if (refusal) {
        throw new PlatformRefusalError(refusal);
      }
      return await execute.apply(tool, args);
    },
  };
}
