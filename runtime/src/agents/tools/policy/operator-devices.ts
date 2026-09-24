/**
 * May this turn reach the operator's paired devices? THE one decider.
 *
 * A paired Easy Rider computer and a paired browser are the operator's own
 * machines, lent to their own agents. Three surfaces reach them, and all three
 * ask this module: `exec` with `host: "node"` (`bash-tools.exec.ts`), the
 * `nodes` tool (screen, input, files and invoke on a companion), and the
 * `browser` tool when it would work in the person's own browser
 * (`tools/browser-tool.ts`). The Easy Rider lines follow the same answer
 * (`prompt/rider-lines.ts`). The companion's own access mode is the operator's
 * gate for WHAT an agent may do there; this is the platform's gate for WHO.
 *
 * DENY BY FACT, NOT BY OWNER AUTHORITY. The owner-only rule is a property of
 * one run's sender, and helpers, workers and system entries of the operator's
 * own chats resolve "not the owner" while doing the operator's work on their
 * computer. So the rule names the turns that are somebody else's, from facts a
 * turn cannot talk its way out of:
 *
 *   `hosted-chat`      a chat somebody on another instance or on a public link
 *                      started (`a2a/conversation/hosted-turn.ts`), for EVERY
 *                      turn in it, the owner's private ones included: the chat
 *                      carries the other side's words, and a result can be
 *                      sent across. A helper of such a chat inherits it
 *                      through its lineage. A store that will not read answers
 *                      "hosted", so this fails closed.
 *   `not-local-agent`  an agent whose local resource principal is not `local`:
 *                      sandboxed agents (customer-facing, public links,
 *                      visitors) and agents with no principal here at all.
 *   `passed-on`        work a denied turn handed on. A team-chat message
 *                      carries the mark on its causal chain
 *                      (`TeamChatCausalChain.deviceDenial`), so the local agent
 *                      it reaches does not act for that turn; a helper chat or
 *                      coding-harness session a denied turn started carries it
 *                      on its session row (`sessions/operator-device-stamp.ts`),
 *                      for good; a job a denied turn created carries it on its
 *                      record, and its coordinator and workers are judged by it
 *                      whoever runs the job (`jobs/store/job-device-mark.ts`).
 *   `phone-caller`     a phone call whose caller is not the operator. Phone
 *                      turns reach the runtime as `webchat`, so the call says
 *                      so itself (`telephonyTurn`) and its owner flag is the
 *                      line's verdict on the caller.
 *   `channel-stranger` a turn from an external messaging channel whose sender
 *                      the channel's own owner check did not match. A helper
 *                      is judged by its lineage and stamp instead, because its
 *                      channel is inherited and its owner flag is always false.
 *
 * Everything else is the operator's: their own chats, their channel accounts,
 * their own phone number, and the helpers those start.
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { readJobDeviceMarkForSession } from "../../../jobs/store/job-device-mark.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { readOperatorDeviceStamp } from "../../../sessions/operator-device-stamp.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import { isAcpSessionKey, isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import type { TeamChatCausalChain } from "../../../sessions/team-chat.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../../utils/message-channel.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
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
  /** The run's owner authority. Read for a channel's turn and a phone call's. */
  senderIsOwner?: boolean;
  /** The channel the turn arrived on (the run's message provider). */
  messageChannel?: string | null;
  /** A phone call's turn (the telephony routing scope): `senderIsOwner` is the caller's verdict. */
  telephonyTurn?: boolean;
  /** The causal chain of the team-chat message that started this turn, if one did. */
  teamChatChain?: TeamChatCausalChain | null;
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

function isHelperSessionKey(sessionKey: string | undefined): sessionKey is string {
  return Boolean(sessionKey && (isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey)));
}

/**
 * Was this work handed on by a denied turn? The chain says so for a turn a
 * team-chat message started; the row says so for a helper chat; the job says
 * so for a job's coordinator and workers, whoever runs the job now. Only a
 * helper can carry a stamp or work for a job, so an ordinary chat costs no
 * read. A store that will not read refuses.
 */
function passedOnFromDeniedTurn(turn: OperatorDeviceTurn, sessionKey: string | undefined): boolean {
  if (turn.teamChatChain?.deviceDenial) {
    return true;
  }
  if (!isHelperSessionKey(sessionKey)) {
    return false;
  }
  try {
    return readOperatorDeviceStamp(sessionKey) !== undefined || readJobDeviceMarkForSession(sessionKey) !== undefined;
  } catch {
    return true;
  }
}

function isExternalMessagingChannel(channel: string | null | undefined): boolean {
  const normalized = normalizeMessageChannel(channel);
  return Boolean(normalized && isDeliverableMessageChannel(normalized));
}

/** Why this turn may not reach the operator's paired devices, or undefined when it may. */
export function resolveOperatorDeviceDenial(turn: OperatorDeviceTurn): OperatorDeviceDenial | undefined {
  const sessionKey = turn.sessionKey?.trim() || undefined;
  if (chatIsHosted(turn)) {
    return "hosted-chat";
  }
  const agentId = turn.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (agentId && resolveAgentLocalResourcePrincipal(agentId) !== "local") {
    return "not-local-agent";
  }
  if (passedOnFromDeniedTurn(turn, sessionKey)) {
    return "passed-on";
  }
  if (turn.senderIsOwner === true) {
    return undefined;
  }
  if (turn.telephonyTurn === true) {
    return "phone-caller";
  }
  if (!isHelperSessionKey(sessionKey) && isExternalMessagingChannel(turn.messageChannel)) {
    return "channel-stranger";
  }
  return undefined;
}

const DENIAL_REASON: Record<OperatorDeviceDenial, string> = {
  "hosted-chat": "this chat was started by somebody outside this instance",
  "not-local-agent": "this agent is sandboxed or has no access to this instance's resources",
  "passed-on": "this work was passed on from a turn that may not use them",
  "phone-caller": "this call is from somebody on the phone who is not the operator",
  "channel-stranger": "this message came from somebody on a channel who is not the operator",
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
  "phone-caller":
    ' If the person may be the operator, tell them: "Call from your own number, the one this phone line has as the operator\'s, to use your computers from here."',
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
