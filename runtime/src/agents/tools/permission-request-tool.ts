/**
 * permission_request: how an agent gets more access, for itself or for
 * another agent (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9).
 *
 * Agents never change permissions themselves. This tool asks: the operator
 * sees a card in this chat ("Nova asks to let Helper use Everything"), and the
 * agent is told the answer as a turn of its own. A sandboxed agent is
 * configured the same way, by its owner asking on its behalf.
 *
 * Only the operator's own chats may ask, decided by the facts that decide who
 * may reach the operator's paired computer (`policy/operator-devices.ts`): a
 * chat somebody else started, a stranger on a channel or a caller on the phone
 * could otherwise talk an agent into asking the operator for Everything.
 */

import { Type } from "@sinclair/typebox";
import { CHANGEABLE_AGENT_TYPES } from "../../canon/agent-types.js";
import { PERMISSION_MODES } from "../../canon/exec-permission-modes.js";
import { PERMISSION_REQUEST_PENDING_TEXT, PERMISSION_TOOL_REQUEST_KINDS } from "../../canon/permission-requests.js";
import {
  raisePermissionRequest,
  withdrawPermissionRequest,
  type PermissionRequestPromptedBy,
} from "../../permission-requests/registry.js";
import { optionalStringEnum } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "./policy/operator-devices.js";

export const PERMISSION_REQUEST_TOOL_NAME = "permission_request";

function text(value: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: value }], details };
}

export type AskForAccessResult =
  | { ok: true; message: string; requestId: string; question: string; alreadyAsked: boolean }
  | { ok: false; message: string; denial?: string };

/**
 * Ask the operator for access on an agent's behalf: the one path every tool
 * that used to grant access itself now takes (`permission_request`, and the
 * sandbox tools' shares). Refused, and nothing asked, from a chat that is not
 * the operator's.
 */
export async function askForAccess(params: {
  requesterId: string;
  targetId?: string;
  change: unknown;
  reason: string;
  sessionKey?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The share member whose words started this turn, which the card names (finding 5). */
  promptedBy?: PermissionRequestPromptedBy;
  /** The operator's own message holds the link asked for (`PermissionRequestRecord.operatorGaveLink`). */
  operatorGaveLink?: true;
}): Promise<AskForAccessResult> {
  const denial = resolveOperatorDeviceDenial(
    params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: params.requesterId },
  );
  if (denial) {
    return {
      ok: false,
      denial,
      message: `Refused: access can be asked for only from the operator's own chats, and ${describeOperatorDeviceDenial(denial)}. Nothing was asked. Tell the person to ask the operator.`,
    };
  }
  const raised = await raisePermissionRequest({
    requesterId: params.requesterId,
    targetId: params.targetId,
    change: params.change,
    reason: params.reason,
    sessionKey: params.sessionKey,
    ...(params.promptedBy ? { promptedBy: params.promptedBy } : {}),
    ...(params.operatorGaveLink ? { operatorGaveLink: true } : {}),
  });
  if (!raised.ok) {
    return { ok: false, message: `Refused: ${raised.reason}. Nothing was asked.` };
  }
  return {
    ok: true,
    message: PERMISSION_REQUEST_PENDING_TEXT,
    requestId: raised.record.id,
    question: raised.record.question,
    alreadyAsked: raised.deduplicated,
  };
}

const PermissionRequestToolSchema = Type.Object({
  action: optionalStringEnum(["request", "withdraw"] as const, {
    description:
      "request (default): ask for access. withdraw: take back a waiting permission request you raised in this chat.",
  }),
  requestId: Type.Optional(
    Type.String({ description: "action=withdraw: id of a waiting permission request you raised in this chat." }),
  ),
  agentId: Type.Optional(
    Type.String({ description: "The agent the access is for. Leave it out to ask for yourself." }),
  ),
  kind: optionalStringEnum(PERMISSION_TOOL_REQUEST_KINDS, {
    description:
      "mode: a permission mode. tools: tools to allow or deny, or the agent's type (profile). workspaces: named workspaces a sandboxed agent may read. sandbox-admin: a sandboxed agent's admin rights over other sandboxes.",
  }),
  mode: optionalStringEnum(PERMISSION_MODES, {
    description:
      "kind=mode: conservative asks before any new program, most-things runs everyday tools, everything runs anything.",
  }),
  allow: Type.Optional(Type.Array(Type.String(), { description: "kind=tools: tool names to allow." })),
  deny: Type.Optional(Type.Array(Type.String(), { description: "kind=tools: tool names to take away." })),
  group: Type.Optional(Type.String({ description: "kind=tools: a tool group to move the agent to." })),
  profile: optionalStringEnum(CHANGEABLE_AGENT_TYPES, {
    description:
      "kind=tools, on its own: make the agent a coding agent or a worker. Its tools, standing skills and recorded type change together; its role, memory, files and chats stay.",
  }),
  share: Type.Optional(Type.Array(Type.String(), { description: "kind=workspaces: workspace ids to share." })),
  unshare: Type.Optional(Type.Array(Type.String(), { description: "kind=workspaces: workspace ids to stop sharing." })),
  enabled: Type.Optional(
    Type.Boolean({ description: "kind=sandbox-admin: true to give admin rights, false to take them away." }),
  ),
  reason: Type.Optional(
    Type.String({ description: "Why the access is needed, in one sentence the operator reads on the card." }),
  ),
});

export function createPermissionRequestTool(options: {
  agentId?: string;
  sessionKey?: string;
  operatorDeviceTurn: OperatorDeviceTurn;
}): AnyAgentTool {
  return {
    name: PERMISSION_REQUEST_TOOL_NAME,
    label: "Ask for access",
    description:
      'Ask the operator for more access, for yourself or for another agent: a permission mode (what it may run on this computer), tools, its type (worker or coding), or for a sandboxed agent you own, workspaces shared with it or admin rights. Agents never change permissions themselves: the operator answers on a card in this chat and you are told the answer, so do not ask them about it again. Ask only for what the task needs, and say why in one sentence. To take back a waiting request you raised in this chat, call with action="withdraw" and its requestId.',
    parameters: PermissionRequestToolSchema,
    execute: async (_toolCallId, args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const requesterId = options.agentId?.trim();
      if (!requesterId) {
        return text("Refused: this chat has no agent to ask for.", { status: "refused" });
      }
      const refuse = (msg: string, extra?: Record<string, unknown>) =>
        text(`Refused: ${msg}`, { status: "refused", ...extra });
      const action =
        params.action === undefined ? "request" : typeof params.action === "string" ? params.action.trim() : "";
      if (action !== "request" && action !== "withdraw") {
        return refuse('action must be "request" or "withdraw".', { reason: "unknown_action" });
      }
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      const denial = resolveOperatorDeviceDenial(options.operatorDeviceTurn);
      if (action === "withdraw") {
        if (denial) {
          return refuse(
            `permission requests can be withdrawn only from the operator's own chats, and ${describeOperatorDeviceDenial(denial)}. Nothing changed.`,
            { denial },
          );
        }
        const id = typeof params.requestId === "string" ? params.requestId.trim() : "";
        if (!id) {
          return refuse("withdraw takes the requestId of a waiting permission request you raised.", {
            reason: "missing_request_id",
          });
        }
        const res = await withdrawPermissionRequest({ id, requesterId, sessionKey: options.sessionKey });
        if (!res.ok) {
          return refuse(res.reason, {
            reason: res.code,
            ...(res.record ? { requestId: res.record.id, requestStatus: res.record.status } : {}),
          });
        }
        const msg = res.alreadyWithdrawn
          ? "Already withdrawn. Nothing changed."
          : "Withdrawn. The card and its Inbox entry are closed; nothing changed.";
        return text(msg, {
          status: "withdrawn",
          requestId: res.record.id,
          ...(res.alreadyWithdrawn ? { alreadyWithdrawn: true } : {}),
        });
      }
      if (!reason && !denial) {
        return text("Refused: give a reason, one sentence the operator reads on the card.", { status: "refused" });
      }
      const { action: _action, requestId: _requestId, agentId, reason: _reason, ...change } = params;
      // A model default is asked for through the models tool, which resolves the model first.
      if (change.kind === "model-default") {
        return text(
          "Refused: this tool asks for a permission mode, tools, workspaces or sandbox admin rights. To change one of the instance's model defaults, use models(action=set).",
          { status: "refused" },
        );
      }
      // Every other kind is raised by the tool that owns what it changes, after its own checks (a harness agent's
      // reach by harness_agent_update, a share by the share tool), so this tool asks only for its own kinds.
      if (!(PERMISSION_TOOL_REQUEST_KINDS as readonly unknown[]).includes(change.kind)) {
        return text(
          `Refused: this tool asks for ${PERMISSION_TOOL_REQUEST_KINDS.join(", ")}. Ask for anything else with the tool that changes it. Nothing was asked.`,
          { status: "refused" },
        );
      }
      const asked = await askForAccess({
        requesterId,
        targetId: typeof agentId === "string" ? agentId : undefined,
        change,
        reason,
        sessionKey: options.sessionKey,
        operatorDeviceTurn: options.operatorDeviceTurn,
      });
      if (!asked.ok) {
        return text(asked.message, { status: "refused", ...(asked.denial ? { denial: asked.denial } : {}) });
      }
      return text(asked.message, {
        status: "pending",
        requestId: asked.requestId,
        question: asked.question,
        ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
      });
    },
  };
}
