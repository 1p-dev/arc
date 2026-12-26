/**
 * Tool: harness_computer_consent -- owner-only surface to list or withdraw
 * stored paired-computer unsandboxed harness consents for ordinary Arc agents
 * (`agents/agent-harness/ordinary-computer-consent-ops.ts`).
 *
 * Strictly read-only (`list`) or access-reducing (`revoke`): this tool never
 * grants consent or raises a permission card. Registered in
 * `TOOLS_PROVISIONING` (main only, never sandbox-reachable) and marked
 * `ownerOnly: true` (also seeded in `OWNER_ONLY_TOOL_NAME_FALLBACKS`).
 *
 * Defense-in-depth inside `execute()`:
 * - Both `list` and `revoke` require `senderIsOwner === true`, a non-sandboxed
 *   local agent principal, an allowed operator-device turn
 *   (`resolveOperatorDeviceDenial` with `turnAct: true`), and a turn free of
 *   steered share-member words or unconfirmed share wakes
 *   (`shareMemberWordsInTurn` / `shareWakeWithoutOperatorWords`).
 * - `revoke` additionally requires the primary operator's own verified message
 *   turn (`currentTurnCarriesOperatorAuthority`), so teammates, cron/timers,
 *   system/harness notices, co-admins, phone calls, and outside turns cannot
 *   withdraw consent on the operator's behalf.
 */

import { currentTurnCarriesOperatorAuthority } from "../../channels/operator/operator-turn-authority.js";
import {
  listOrdinaryComputerConsents,
  type OrdinaryComputerConsentOpsDeps,
  revokeOrdinaryComputerConsent,
} from "../agent-harness/ordinary-computer-consent-ops.js";
import { isAgentJailed, resolveAgentLocalResourcePrincipal } from "../policy/local-resource-principal.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import {
  SHARE_MEMBER_IN_TURN,
  SHARE_WAKE_TURN,
  shareMemberWordsInTurn,
  shareWakeWithoutOperatorWords,
} from "../share-member-turn.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "./policy/operator-devices.js";

export const HARNESS_COMPUTER_CONSENT_TOOL_NAME = "harness_computer_consent";

const ACTIONS = ["list", "revoke"] as const;
type Action = (typeof ACTIONS)[number];

export type HarnessComputerConsentToolContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  sessionId?: unknown;
  runId?: unknown;
  senderIsOwner?: unknown;
  sandboxed?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
  messageChannel?: unknown;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  primaryOperatorTurn?: unknown;
  inputProvenanceKind?: unknown;
  telephonyTurn?: unknown;
  opsDeps?: OrdinaryComputerConsentOpsDeps;
};

function jsonText(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    details: data,
  };
}

function err(error: string, message: string) {
  return jsonText({ status: "error", error, message });
}

function baseTurnRefusal(ctx: HarnessComputerConsentToolContext) {
  if (ctx.senderIsOwner !== true) {
    return err(
      "operator_only",
      "Only the operator can list or withdraw paired-computer harness consent. Nothing was changed.",
    );
  }
  if (ctx.sandboxed === true) {
    return err(
      "sandboxed_agent",
      "A sandboxed agent cannot list or withdraw paired-computer harness consent. Nothing was changed.",
    );
  }
  const callerAgentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  if (!callerAgentId) {
    return err("caller_identity_required", "A caller agent identity is required. Nothing was changed.");
  }
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined;
  if (
    resolveAgentLocalResourcePrincipal(callerAgentId, { sessionKey }) !== "local" ||
    isAgentJailed(callerAgentId, { sessionKey })
  ) {
    return err(
      "sandboxed_agent",
      "A sandboxed agent cannot list or withdraw paired-computer harness consent. Nothing was changed.",
    );
  }
  const runId = typeof ctx.runId === "string" ? ctx.runId : undefined;
  const turn: OperatorDeviceTurn = ctx.operatorDeviceTurn ?? {
    ...(sessionKey ? { sessionKey } : {}),
    agentId: callerAgentId,
    ...(runId ? { runId } : {}),
    ...(ctx.telephonyTurn === true ? { telephonyTurn: true } : {}),
  };
  if (!turn.sessionKey?.trim() && !turn.runId?.trim() && !turn.origin) {
    return err(
      "operator_only",
      "Paired-computer harness consent can only be managed from an operator chat turn; this call names none. Nothing was changed.",
    );
  }
  const denial = resolveOperatorDeviceDenial({ ...turn, turnAct: true });
  if (denial) {
    return err(
      "operator_only",
      `Paired-computer harness consent is the operator's, and ${describeOperatorDeviceDenial(denial)}. Nothing was changed.`,
    );
  }
  const sessionId = typeof ctx.sessionId === "string" && ctx.sessionId.trim() ? ctx.sessionId.trim() : undefined;
  if (shareMemberWordsInTurn(sessionId)) {
    return err(
      SHARE_MEMBER_IN_TURN.code,
      "What a member of a share sent has joined this turn, so paired-computer harness consent cannot be read or changed for the rest of this turn. Nothing was changed.",
    );
  }
  if (shareWakeWithoutOperatorWords(sessionId)) {
    return err(
      SHARE_WAKE_TURN.code,
      "A share started this turn and the operator has not typed in it yet, so paired-computer harness consent cannot be read or changed here. Nothing was changed.",
    );
  }
  return null;
}

export function createHarnessComputerConsentTool(ctx: HarnessComputerConsentToolContext = {}) {
  return {
    name: HARNESS_COMPUTER_CONSENT_TOOL_NAME,
    label: "Paired-computer harness consent",
    ownerOnly: true,
    description:
      "Lists or withdraws stored operator consent for ordinary Arc agents to run unsandboxed coding harnesses on paired computers. " +
      "action=list (optional agentId, nodeId, machine) shows each recorded (agentId, nodeId, machine, approvedAt, approvedBy) entry. " +
      "action=revoke (requires at least one of agentId, nodeId, or machine; prefer nodeId from list) immediately withdraws matching consent and closes any running unsandboxed harness sessions for that target. " +
      "This tool only reads or reduces access and never grants consent. Main and owner only.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [...ACTIONS],
          description:
            "list: show recorded ordinary-agent paired-computer consents. revoke: withdraw matching consent and close running unsandboxed sessions.",
        },
        agentId: {
          type: "string",
          description:
            "Ordinary agent id. On list: filter to one agent. On revoke: withdraw consent for this agent on the named computer, or on every paired computer when nodeId and machine are omitted.",
        },
        nodeId: {
          type: "string",
          description:
            "Paired computer immutable nodeId from action=list (preferred over machine name, including after rename or removal).",
        },
        machine: {
          type: "string",
          description:
            "Paired computer name. On list: filter to one computer. On revoke: withdraw consent on this computer for agentId, or for every ordinary agent when agentId is omitted.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = baseTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const action = typeof params.action === "string" ? (params.action.trim() as Action) : ("" as Action);
      if (!ACTIONS.includes(action)) {
        return err("invalid_action", `action must be one of ${ACTIONS.join(", ")}.`);
      }

      const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
      const nodeId = typeof params.nodeId === "string" ? params.nodeId : undefined;
      const machine = typeof params.machine === "string" ? params.machine : undefined;

      if (action === "list") {
        const consents = listOrdinaryComputerConsents(
          {
            ...(agentId !== undefined ? { agentId } : {}),
            ...(nodeId !== undefined ? { nodeId } : {}),
            ...(machine !== undefined ? { machine } : {}),
          },
          ctx.opsDeps,
        );
        return jsonText({ status: "ok", consents });
      }

      if (
        !currentTurnCarriesOperatorAuthority({
          messageChannel: typeof ctx.messageChannel === "string" ? ctx.messageChannel : undefined,
          senderIsOwner: ctx.senderIsOwner === true,
          ownerAuthoritySource: ctx.ownerAuthoritySource,
          primaryOperatorTurn: ctx.primaryOperatorTurn === true,
          inputProvenanceKind: typeof ctx.inputProvenanceKind === "string" ? ctx.inputProvenanceKind : undefined,
          telephonyTurn: ctx.telephonyTurn === true,
        })
      ) {
        return err(
          "operator_only",
          "Only the operator's own verified message turn can withdraw paired-computer harness consent. Nothing was changed.",
        );
      }

      const result = await revokeOrdinaryComputerConsent(
        {
          ...(agentId !== undefined ? { agentId } : {}),
          ...(nodeId !== undefined ? { nodeId } : {}),
          ...(machine !== undefined ? { machine } : {}),
          reason: "agent_tool_revoked",
        },
        ctx.opsDeps,
      );
      if (!result.ok) {
        return err(result.error, result.message);
      }
      const message =
        result.revoked > 0
          ? `Withdrew ${result.revoked} paired-computer harness consent${result.revoked === 1 ? "" : "s"}${
              result.sessionsEnded > 0
                ? ` and closed ${result.sessionsEnded} live unsandboxed session${result.sessionsEnded === 1 ? "" : "s"}`
                : ""
            }.`
          : result.sessionsEnded > 0
            ? `No stored consent matched; closed ${result.sessionsEnded} live unsandboxed session${result.sessionsEnded === 1 ? "" : "s"}.`
            : "No matching paired-computer harness consent was stored.";
      return jsonText({
        status: "ok",
        ...(result.agentId ? { agentId: result.agentId } : {}),
        ...(result.nodeId ? { nodeId: result.nodeId } : {}),
        revoked: result.revoked,
        sessionsEnded: result.sessionsEnded,
        message,
      });
    },
  };
}
