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
 * reads too (`pins/turn-from-inside.ts`), set where the message entered and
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
 *                      inside maker started, asked by the inside rule.
 *
 * The operator's turns may reach them, and so may this instance's own hooks,
 * scheduled jobs and API clients, as they could before the stamp, on every
 * surface but those the inside rule decides. Exec on the paired computer and
 * a coding harness's start, send, steer and delivery ask the inside rule
 * (`insideTurnDrives`, below): only a turn positively inside this
 * installation passes.
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { originReachesOperatorDevices, type TurnOrigin, turnIsInside } from "../../../sessions/message-origin.js";

// The origin half of the inside rule; its owner is the origin module.
export { turnIsInside };
import { type ExternalDirectChat, externalDirectChatOf } from "../../../sessions/external-direct-chat.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import { deriveSessionChatType, isAcpSessionKey, isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import {
  readSessionOrigin,
  readSessionRecordedTurnOrigin,
  readSessionSharedChat,
} from "../../../sessions/session-origin.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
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
   * The call is one the inside rule decides (`insideTurnDrives`): exec on the paired computer, or a harness start, send,
   * steer or delivery. Every other gate (the nodes tool, the Trash, sign-in and permission cards, exec-approval
   * routing, the browser, the machines list) leaves it out and keeps the turn-origin rule alone.
   */
  byInsideRule?: boolean;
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

/** Pure. The reason a turn of this origin may not reach the devices, or undefined when it may. */
export function deviceDenialForOrigin(turn: TurnOrigin, telephonyTurn?: boolean): OperatorDeviceDenial | undefined {
  if (originReachesOperatorDevices(turn.origin)) {
    return undefined;
  }
  if (turn.passedOn || turn.origin === undefined) {
    return "passed-on";
  }
  if (turn.origin === "remote") {
    return "hosted-chat";
  }
  return telephonyTurn ? "phone-caller" : "channel-stranger";
}

/**
 * A question about a session with no turn named (which chats a Sidekick
 * announcement may reach): answered from the origin its row RECORDS, the one
 * it was started with or else its latest turn's (`readSessionRecordedTurnOrigin`).
 * A session started by an outside turn is that turn's. A row that records no
 * origin is outside, whatever its door or owner authority (T-inside-rule,
 * trust 08:18). A store that will not read refuses.
 */
function sessionQuestionOrigin(sessionKey: string | undefined): TurnOrigin {
  if (!sessionKey) {
    return { passedOn: true };
  }
  try {
    const origin = readSessionOrigin(sessionKey) ?? readSessionRecordedTurnOrigin(sessionKey);
    if (origin === undefined) {
      return { passedOn: true };
    }
    return origin === "operator" ? { origin: "operator", passedOn: false } : { origin, passedOn: true };
  } catch {
    return { passedOn: true };
  }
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
 * `byInsideRule`). Nowhere else decides it.
 */
export function insideTurnDrives(
  params: { sessionKey: string; turn: TurnOrigin },
  deps: InsideRuleDeps = defaultInsideRuleDeps,
): boolean {
  return turnIsInside(params.turn) && insideSessionMayDrive(params.sessionKey, deps);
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
  const runId = turn.runId?.trim();
  if (turn.byInsideRule === true) {
    // No session and no turn held: nothing shows it is inside. Never the session's row alone, which says nothing of
    // this turn.
    const origin: TurnOrigin = turn.origin ?? (runId ? readRunTurnOrigin(runId) : { passedOn: true });
    if (sessionKey && insideTurnDrives({ sessionKey, turn: origin })) {
      return undefined;
    }
    return deviceDenialForOrigin(origin, turn.telephonyTurn) ?? "outside-entry";
  }
  if (!turn.origin && !runId && !sessionKey) {
    // A tool set built for no session and no run (a tool catalogue) has no
    // turn to judge, and is answered as it was before the stamp.
    return undefined;
  }
  const origin = turn.origin ?? (runId ? readRunTurnOrigin(runId) : sessionQuestionOrigin(sessionKey));
  return deviceDenialForOrigin(origin, turn.telephonyTurn);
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
 * A call `byInsideRule` says reaches the computer (every `nodes` action but listing nodes and their status) asks the inside rule.
 */
export function withOperatorDeviceCheckAtCall(
  turn: OperatorDeviceTurn,
  tool: AnyAgentTool,
  byInsideRule?: (params: unknown) => boolean,
): AnyAgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (...args: Parameters<AnyAgentTool["execute"]>) => {
      const noTurn = !turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin;
      const callTurn = byInsideRule?.(args[1]) === true ? { ...turn, byInsideRule: true } : turn;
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
