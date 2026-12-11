/**
 * sandbox_nudge -- prompts a sandboxed agent to take one turn in an existing
 * channel chat with a peer and deliver its reply on that channel.
 *
 * Any non-sandboxed local agent on an owner-flagged turn (`origin: "operator"`,
 * checked at dispatch by `outside-turn-gate` and fail-closed here) may call it
 * -- including leads or workers following up on a visitor's recorded question.
 * The owner flag gates the caller only: the nudged sandboxed turn itself stays
 * outside, carries no `origin: "operator"`, gets no `ownerTurnAuthorized`, and
 * keeps its fixed `SANDBOX_BUILTINS` jail unchanged. The instruction is
 * recorded with `localAuthor: { kind: "owner" }` so the transcript and model
 * see it came from the owner's side rather than the peer.
 *
 * When `suggestionId` is provided, the referenced `sandbox_suggestions` row is
 * verified against `agentId` and `sessionKey`, fenced as untrusted visitor
 * content beside the owner's instruction, and marked `"reviewed"` once the
 * turn is enqueued.
 */
import { randomUUID } from "node:crypto";
import { isA2aHostedSessionKeyShape } from "../../../a2a/conversation/hosted-turn.js";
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
import { wrapExternalContent } from "../../../security/external-content.js";
import { externalDirectChatOf } from "../../../sessions/external-direct-chat.js";
import { deriveSessionChatType } from "../../../sessions/session-key-utils.js";
import { isDeliverableMessageChannel, type GatewayMessageChannel } from "../../../utils/message-channel.js";
import {
  isAgentJailed,
  readAgentJailStatus,
  resolveAgentLocalResourcePrincipal,
} from "../../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID } from "../../policy/system-agents.js";
import type { OperatorDeviceTurn } from "../../tools/policy/operator-devices.js";
import {
  isOutsideTurnForGate,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
} from "../../tools/policy/outside-turn-gate.js";
import { currentTurnUseScope } from "../../turn-use-scope.js";
import { getSandboxSuggestion, setSandboxSuggestionStatus, type SandboxSuggestion } from "../suggestions/store.js";

export const SANDBOX_NUDGE_DESCRIPTION =
  "Prompts a sandboxed agent to take one turn in an existing peer channel chat and deliver its reply there, marked as from its owner. Optionally links a recorded suggestion and marks it reviewed. Owner-flagged turns only; its jail stays fixed.";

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

function composeNudgeText(params: {
  agentId: string;
  instruction: string;
  suggestion: SandboxSuggestion | null;
}): string {
  if (!params.suggestion) {
    return params.instruction;
  }
  const recordedAt = new Date(params.suggestion.createdAtMs).toISOString();
  const header = `Recorded ${params.suggestion.kind} (${params.suggestion.id} | ${recordedAt} | topic ${params.suggestion.topic}):`;
  const fencedQuestion = wrapExternalContent(params.suggestion.text, {
    source: "public_visitor",
    sender: `sandboxed agent ${params.agentId}`,
    includeWarning: false,
  });
  return [header, fencedQuestion, "", "Owner instruction:", params.instruction].join("\n");
}

export type SandboxNudgeToolDeps = {
  deliverNudge?: typeof deliverSandboxOwnerNudgeSessionInput;
  loadConfig?: () => PlayerOneConfig;
  getSuggestion?: typeof getSandboxSuggestion;
  setSuggestionStatus?: typeof setSandboxSuggestionStatus;
  nowMs?: () => number;
};

export function createSandboxNudgeTool(
  callerAgentId: string,
  config?: PlayerOneConfig,
  opts: { sessionKey?: string; runId?: string; operatorDeviceTurn?: OperatorDeviceTurn } = {},
  deps: SandboxNudgeToolDeps = {},
) {
  const deliverNudge = deps.deliverNudge ?? deliverSandboxOwnerNudgeSessionInput;
  const readConfig = deps.loadConfig ?? loadConfig;
  const readSuggestion = deps.getSuggestion ?? getSandboxSuggestion;
  const updateSuggestionStatus = deps.setSuggestionStatus ?? setSandboxSuggestionStatus;
  const nowMs = deps.nowMs ?? (() => Date.now());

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
            "Owner instruction or answer for the sandboxed agent's single turn (marked as from its owner, not the peer).",
        },
        suggestionId: {
          type: "string",
          description:
            "Optional id of a suggestion recorded by that agent in this chat; its recorded question is shown fenced beside the instruction and the suggestion is marked reviewed.",
        },
      },
    },
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
      const rawSessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
      const instruction = typeof params.instruction === "string" ? params.instruction.trim() : "";
      let suggestionId: string | undefined;
      if (params.suggestionId !== undefined) {
        if (typeof params.suggestionId !== "string" || !params.suggestionId.trim()) {
          return err("invalid_suggestion_id", "suggestionId must be a non-empty string when provided");
        }
        suggestionId = params.suggestionId.trim();
      }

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

      if (
        !callerAgentId?.trim() ||
        isAgentJailed(callerAgentId) ||
        resolveAgentLocalResourcePrincipal(callerAgentId) !== "local"
      ) {
        return err("caller_not_allowed", "Only a non-sandboxed local agent may nudge a sandboxed agent.");
      }

      // Owner-flag check on the caller (fail-closed defense-in-depth behind outside-turn-gate).
      if (
        isOutsideTurnForGate({
          turnOrigin: opts.operatorDeviceTurn?.origin,
          runId: opts.operatorDeviceTurn?.runId ?? opts.runId,
          useContext: currentTurnUseScope(),
        })
      ) {
        return err(OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE);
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

      let linkedSuggestion: SandboxSuggestion | null = null;
      if (suggestionId) {
        linkedSuggestion = readSuggestion({ agentId, id: suggestionId });
        if (!linkedSuggestion) {
          return err(
            "suggestion_not_found",
            `No recorded suggestion '${suggestionId}' found for sandboxed agent '${agentId}'.`,
          );
        }
        const suggestionSessionKey = linkedSuggestion.sessionKey?.trim().toLowerCase();
        if (!suggestionSessionKey || suggestionSessionKey !== canonicalSessionKey) {
          return err(
            "suggestion_session_mismatch",
            `Suggestion '${suggestionId}' is not tied to chat '${canonicalSessionKey}' and cannot be attached here.`,
          );
        }
      }

      const text = composeNudgeText({
        agentId,
        instruction,
        suggestion: linkedSuggestion,
      });

      const runScope = opts.operatorDeviceTurn?.runId?.trim() || opts.runId?.trim() || randomUUID();
      const receipt = await deliverNudge({
        sessionKey: canonicalSessionKey,
        idempotencyKey: `sandbox-nudge:${canonicalSessionKey}:${runScope}:${toolCallId}`,
        input: {
          kind: "user",
          text,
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

      if (receipt.status === "duplicate") {
        return err("duplicate_nudge", "This nudge was already enqueued.", {
          deliveryId: receipt.deliveryId,
          status: receipt.status,
        });
      }

      let suggestionStatusChanged: boolean | undefined;
      if (linkedSuggestion) {
        const changed = await updateSuggestionStatus({
          agentId,
          ids: [linkedSuggestion.id],
          status: "reviewed",
          nowMs: nowMs(),
        });
        suggestionStatusChanged = changed > 0;
      }

      return ok({
        ok: true,
        status: receipt.status,
        deliveryId: receipt.deliveryId,
        agentId,
        sessionKey: canonicalSessionKey,
        channel: route.channel,
        to: route.to,
        ...(route.accountId ? { accountId: route.accountId } : {}),
        ...(linkedSuggestion
          ? {
              suggestionId: linkedSuggestion.id,
              suggestionStatus: "reviewed",
              suggestionStatusChanged,
            }
          : {}),
      });
    },
  };
}
