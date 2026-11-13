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
 *   `phone-caller`     a phone call whose caller is not the operator.
 *   `channel-stranger` a message from somebody on a channel who is not the
 *                      operator.
 *
 * The operator's turns may reach them, and so may this instance's own hooks,
 * scheduled jobs and API clients, as they could before the stamp.
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { originReachesOperatorDevices, type TurnOrigin } from "../../../sessions/message-origin.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import { isSubagentSessionKey } from "../../../sessions/session-key-utils.js";
import { readSessionOrigin } from "../../../sessions/session-origin.js";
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
 * announcement may reach): answered from the origin its row records. A
 * session started by an outside turn is that turn's; any other is the
 * operator's, as it was before the stamp. A store that will not read refuses.
 */
function sessionQuestionOrigin(sessionKey: string | undefined): TurnOrigin {
  if (!sessionKey) {
    return { passedOn: true };
  }
  try {
    const origin = readSessionOrigin(sessionKey);
    return origin === undefined || origin === "operator"
      ? { origin: "operator", passedOn: false }
      : { origin, passedOn: true };
  } catch {
    return { passedOn: true };
  }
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

/**
 * A device tool that asks this decider again on every call, as exec and the
 * browser do, so a turn cannot call a device tool it was built with once it
 * may not reach the devices. A call that names neither a session nor a run
 * (nor an origin its caller holds) has no turn to judge, and is refused.
 */
export function withOperatorDeviceCheckAtCall(turn: OperatorDeviceTurn, tool: AnyAgentTool): AnyAgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (...args: Parameters<AnyAgentTool["execute"]>) => {
      const noTurn = !turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin;
      const refusal = noTurn
        ? operatorDeviceRefusal("passed-on", "computer")
        : resolveOperatorDeviceRefusal(turn, "computer");
      if (refusal) {
        throw new PlatformRefusalError(refusal);
      }
      return await execute.apply(tool, args);
    },
  };
}
