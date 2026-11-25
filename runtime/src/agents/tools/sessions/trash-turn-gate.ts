/**
 * Who may reach the Trash and delete chats from a tool: the one gate the `trash` tool and the old session-recovery
 * tools that trash, restore, delete or rewire chats (`oc_sessions_delete`, `oc_sessions_restore_from_trash`,
 * `oc_sessions_batch`, `oc_sessions_recover_all`, and `oc_sessions_repoint` and `oc_sessions_adopt`, which point a
 * chat at another transcript or create one from a file) all ask, so they answer alike.
 *
 * The Trash is the whole instance's, every agent's deleted chats in every project, and moving a running harness's chat
 * there ends its turn. So only the operator, the installation's own agents and the jobs they wrote reach it (Frank's
 * inside rule, 24 Nov 2026), from a chat: never a sandboxed or public agent, a contact's DM, a webhook, an API turn,
 * another instance's hosted chat, or work passed on from one of them. The tools are also owner-only, so a non-owner
 * sender is never offered them; this gate is the second half, at call, on the turn itself.
 *
 * The turn is judged by `resolveOperatorDeviceDenial`, the inside rule the PC and harness tools ask, and by nothing
 * else here, so a change to that rule reaches every Trash tool through this one call.
 */

import { agentHasLocalResourcePrincipal } from "../../policy/local-resource-principal.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "../policy/operator-devices.js";

/** What a Trash tool is built with: its caller agent, its chat and the turn's facts. All server-side. */
export type TrashTurnContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

/** A refusal in the tool-result shape the Trash tools already answer with. */
export type TrashTurnRefusal = { status: "error"; error: string; message: string };

function refusal(error: string, message: string): TrashTurnRefusal {
  return { status: "error", error, message };
}

/** Why this call may not reach the Trash, or null when it may. Fails closed on a missing caller or chat. */
export function trashTurnRefusal(ctx: TrashTurnContext): TrashTurnRefusal | null {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  if (!agentId) {
    return refusal("caller_identity_required", "A caller agent identity is required.");
  }
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return refusal("sandboxed_agent", "A sandboxed agent does not reach the Trash. Ask the operator's main agent.");
  }
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  const turn = ctx.operatorDeviceTurn ?? { sessionKey, agentId };
  if (!turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin) {
    // `resolveOperatorDeviceDenial` answers a turn-less catalogue build as allowed; a call is never that.
    return refusal(
      "operator_only",
      "The Trash is reached from a chat; this call names none. Nothing was read or changed.",
    );
  }
  const denial = resolveOperatorDeviceDenial(turn);
  if (denial) {
    return refusal(
      "operator_only",
      `The Trash is the operator's, and ${describeOperatorDeviceDenial(denial)}. Nothing was read or changed.`,
    );
  }
  return null;
}
