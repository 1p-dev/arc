import { isA2aHostedSessionKeyShape } from "../../../a2a/conversation/hosted-turn.js";
/**
 * sandbox_nudge -- owner-only prompt to make a sandboxed agent take one turn
 * in an existing channel chat with a peer and deliver its reply on that channel.
 *
 * The owner flag gates the caller only (`outside-turn-gate` + in-tool check +
 * `assertOwnerOrThrow`). The nudged sandboxed turn itself stays outside, carries
 * no `origin: "operator"`, gets no `ownerTurnAuthorized`, and keeps its fixed
 * `SANDBOX_BUILTINS` jail unchanged. The instruction is recorded with
 * `localAuthor: { kind: "owner" }` so the transcript and model see it came from
 * the owner rather than the peer.
 */
import { loadConfig, type PlayerOneConfig } from "../../../config/config.js";
import { getSessionEntry, resolveStorePath, type SessionEntry } from "../../../config/sessions.js";
import {
  deliverSandboxOwnerNudgeSessionInput,
  SANDBOX_OWNER_NUDGE_PROVENANCE,
} from "../../../gateway/session-input-runtime.js";
import { resolveAgentDeliveryPlan } from "../../../infra/outbound/agent-delivery.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../../routing/session-key.js";
import { externalDirectChatOf } from "../../../sessions/external-direct-chat.js";
import { deriveSessionChatType } from "../../../sessions/session-key-utils.js";
import { isDeliverableMessageChannel, type GatewayMessageChannel } from "../../../utils/message-channel.js";
import { readAgentJailStatus } from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID } from "../../policy/system-agents.js";
import type { OperatorDeviceTurn } from "../../tools/policy/operator-devices.js";
import {
  isOutsideTurnForGate,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
} from "../../tools/policy/outside-turn-gate.js";
import { assertOwnerOrThrow } from "../ownership.js";

export const SANDBOX_NUDGE_DESCRIPTION =
  "Owner only: prompts a sandboxed agent to take one turn in an existing channel chat with a peer and deliver its reply on that channel, marked as an instruction from its owner. Its tools stay fixed by its jail.";

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  const payload = { ok: false, error: code, message, ...extra };
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload };
}

function resolvePeerDeliveryRoute(params: { cfg: PlayerOneConfig; sessionKey: string; entry: SessionEntry }): {
  channel: GatewayMessageChannel;
  to: string;
  accountId?: string;
  threadId?: string | number;
} | null {
  const plan = resolveAgentDeliveryPlan({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    sessionEntry: params.entry,
    wantsDelivery: true,
  });
  let channel: string | undefined = isDeliverableMessageChannel(plan.resolvedChannel)
    ? plan.resolvedChannel
    : undefined;
  let to = plan.resolvedTo?.trim() || undefined;
  let accountId = plan.resolvedAccountId?.trim() || undefined;
  const threadId = plan.resolvedThreadId;

  if (!channel || !to) {
    const directChat = externalDirectChatOf(params.sessionKey);
    if (directChat && isDeliverableMessageChannel(directChat.channel)) {
      channel = channel ?? directChat.channel;
      to = to ?? directChat.peerId;
      accountId = accountId ?? directChat.accountId;
    }
  }

  if (!channel || !isDeliverableMessageChannel(channel) || !to) {
    return null;
  }
  return {
    channel,
    to,
    ...(accountId ? { accountId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  };
}

export type SandboxNudgeToolDeps = {
  deliverNudge?: typeof deliverSandboxOwnerNudgeSessionInput;
  loadConfig?: () => PlayerOneConfig;
};

export function createSandboxNudgeTool(
  callerAgentId: string,
  config?: PlayerOneConfig,
  opts: { sessionKey?: string; runId?: string; operatorDeviceTurn?: OperatorDeviceTurn } = {},
  deps: SandboxNudgeToolDeps = {},
) {
  const deliverNudge = deps.deliverNudge ?? deliverSandboxOwnerNudgeSessionInput;
  const readConfig = deps.loadConfig ?? loadConfig;

  return {
    name: "sandbox_nudge",
    label: "Nudge a sandboxed agent",
    description: SANDBOX_NUDGE_DESCRIPTION,
    parameters: {
      type: "object",
      required: ["agentId", "sessionKey", "instruction"],
      properties: {
        agentId: { type: "string", description: "Target sandboxed agent id." },
        sessionKey: {
          type: "string",
          description: "Existing peer channel session key for that sandboxed agent.",
        },
        instruction: {
          type: "string",
          description:
            "Owner instruction for the sandboxed agent's single turn (marked as from its owner, not the peer).",
        },
      },
    },
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
      const rawSessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
      const instruction = typeof params.instruction === "string" ? params.instruction.trim() : "";

      if (!agentId) {
        return err("missing_agent_id", "agentId is required");
      }
      if (!rawSessionKey) {
        return err("missing_session_key", "sessionKey is required");
      }
      if (!instruction) {
        return err("missing_instruction", "instruction is required");
      }
      if (agentId === ENGRAM_AGENT_ID) {
        return err("protected_system_agent", "Engram cannot be nudged.");
      }

      // Owner-flag check on the caller (defense-in-depth behind outside-turn-gate).
      const hasTurnContext = opts.operatorDeviceTurn !== undefined || opts.runId !== undefined;
      if (
        hasTurnContext &&
        isOutsideTurnForGate({
          turnOrigin: opts.operatorDeviceTurn?.origin,
          runId: opts.operatorDeviceTurn?.runId ?? opts.runId,
        })
      ) {
        return err(OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE);
      }

      try {
        assertOwnerOrThrow(callerAgentId, agentId);
      } catch (e) {
        return err("not_owner", e instanceof Error ? e.message : String(e));
      }

      if (readAgentJailStatus(agentId) !== "jailed") {
        return err("not_sandboxed", `agent '${agentId}' is not sandboxed`);
      }

      const canonicalSessionKey = rawSessionKey.toLowerCase();
      const parsed = parseAgentSessionKey(canonicalSessionKey);
      if (!parsed || normalizeAgentId(parsed.agentId) !== normalizeAgentId(agentId)) {
        return err("session_agent_mismatch", `sessionKey '${rawSessionKey}' does not belong to agent '${agentId}'`);
      }
      const chatType = deriveSessionChatType(canonicalSessionKey);
      if (
        isSubagentSessionKey(canonicalSessionKey) ||
        isAcpSessionKey(canonicalSessionKey) ||
        isA2aHostedSessionKeyShape(canonicalSessionKey) ||
        (chatType !== "direct" && chatType !== "group" && chatType !== "channel")
      ) {
        return err("not_peer_session", `sessionKey '${rawSessionKey}' is not a peer channel session`);
      }

      const cfg = config ?? readConfig();
      const storePath = resolveStorePath(cfg.session?.store, { agentId });
      const entry = getSessionEntry(storePath, canonicalSessionKey);
      if (!entry?.sessionId?.trim()) {
        return err(
          "peer_session_not_found",
          `No existing peer session found for '${agentId}' at '${canonicalSessionKey}'. The peer must already have a session with this agent.`,
        );
      }

      const route = resolvePeerDeliveryRoute({
        cfg,
        sessionKey: canonicalSessionKey,
        entry,
      });
      if (!route) {
        return err("no_delivery_route", `Peer session '${canonicalSessionKey}' has no deliverable channel route.`);
      }

      const receipt = await deliverNudge({
        sessionKey: canonicalSessionKey,
        idempotencyKey: `sandbox-nudge:${toolCallId}`,
        input: {
          kind: "user",
          text: instruction,
          inputProvenance: SANDBOX_OWNER_NUDGE_PROVENANCE,
        },
        delivery: {
          deliver: true,
          channel: route.channel,
          to: route.to,
          ...(route.accountId ? { accountId: route.accountId } : {}),
          ...(route.threadId !== undefined ? { threadId: route.threadId } : {}),
        },
      });

      return ok({
        ok: true,
        status: receipt.status,
        deliveryId: receipt.deliveryId,
        agentId,
        sessionKey: canonicalSessionKey,
        channel: route.channel,
        to: route.to,
        ...(route.accountId ? { accountId: route.accountId } : {}),
      });
    },
  };
}
