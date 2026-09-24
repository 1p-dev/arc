/**
 * May this turn reach the operator's paired devices? THE one decider.
 *
 * A paired Easy Rider computer and a paired browser are the operator's own
 * machines, lent to their own agents. Three surfaces reach them, and all three
 * ask this module: `exec` with `host: "node"` (`bash-tools.exec.ts`), the
 * `nodes` tool (screen, input, files and invoke on a companion), and the
 * `browser` tool when it would work in the person's own browser
 * (`tools/browser-tool.ts`). The companion's own access mode is the operator's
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
 *   `channel-stranger` a turn from an external messaging channel whose sender
 *                      the channel's own owner check did not match. A helper
 *                      is judged by its lineage instead, because its channel is
 *                      inherited and its owner flag is always false.
 *
 * Everything else is the operator's: their own chats, their channel accounts,
 * and the helpers those start.
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import { isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../../utils/message-channel.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";

export type OperatorDeviceDenial = "hosted-chat" | "not-local-agent" | "channel-stranger";

/** What a turn is, in the facts the decision reads. All server-side. */
export type OperatorDeviceTurn = {
  sessionKey?: string | null;
  /** The run's agent; the session key's when absent. */
  agentId?: string | null;
  /** The parent chat of a helper, when the run knows it before the store does. */
  spawnedBy?: string | null;
  /** The run's owner authority. Read only for an external channel's turn. */
  senderIsOwner?: boolean;
  /** The channel the turn arrived on (the run's message provider). */
  messageChannel?: string | null;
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
  if (
    turn.senderIsOwner !== true &&
    !(sessionKey && isSubagentSessionKey(sessionKey)) &&
    isExternalMessagingChannel(turn.messageChannel)
  ) {
    return "channel-stranger";
  }
  return undefined;
}

const DENIAL_REASON: Record<OperatorDeviceDenial, string> = {
  "hosted-chat": "this chat was started by somebody outside this instance",
  "not-local-agent": "this agent is sandboxed or has no access to this instance's resources",
  "channel-stranger": "this message came from somebody on a channel who is not the operator",
};

/**
 * The refusal every device surface throws. It names the surface and the reason,
 * says nothing ran, and gives the one way on: the operator's own chat.
 */
export function operatorDeviceRefusal(denial: OperatorDeviceDenial, surface: "computer" | "browser"): string {
  const what = surface === "computer" ? "the operator's paired computer" : "the operator's own browser";
  return (
    `Refused: ${what} is out of reach here because ${DENIAL_REASON[denial]}. Nothing was run on it. ` +
    "Only the operator's own chats and the helpers they start can use their paired computers and browser; " +
    "do the work on this instance instead, or tell the person to ask the operator."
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
