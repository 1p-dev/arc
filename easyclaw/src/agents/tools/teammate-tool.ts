import { Type } from "@sinclair/typebox";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { jsonResult, textResult } from "./common.js";
import type { AnyAgentTool } from "./common.js";

const TeammateToolSchema = Type.Object({
  action: Type.Union([Type.Literal("start"), Type.Literal("send")]),
  agentId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description: "Target agent for action=start. A new chat session is created.",
    }),
  ),
  sessionKey: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Exact existing target for action=send, or an optional new canonical key to create for action=start.",
    }),
  ),
  label: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description:
        "Target an existing session by its unique label for action=send (e.g. an ACP coding-harness session spawned with a label) when the exact sessionKey is not at hand.",
    }),
  ),
  message: Type.String({
    minLength: 1,
    description:
      "The message to deliver. For action=start, do not put a callback or return sessionKey in this text: the gateway attaches the authoritative sender route separately.",
  }),
  replyTo: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: 50,
      description:
        "Optional reply IDs this message relates to. Cosmetic correlation only; never used for routing or delivery.",
    }),
  ),
});

export function createTeammateTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAction = createAgentChatRuntime(options);
  return {
    label: "Teammate",
    name: "teammate",
    description:
      "Send a message to another agent session. Use action=start with agentId to create a chat, or action=send with an exact sessionKey or unique label. Delivery is durable: an active target is interrupted or steered and an idle target starts a turn. Accepted sends report hopsRemaining for the current causal chain. The tool call and send are visible in chat, so do not narrate, repeat, or announce an accepted send. ACP harness targets relay their final answer here. The returned replyId and optional replyTo are cosmetic correlation only.",
    parameters: TeammateToolSchema,
    execute: async (toolCallId, args, _signal, onUpdate) => {
      const input = args as Record<string, unknown>;
      const action = input.action;
      if (action === "start") {
        if (typeof input.agentId !== "string" || !input.agentId.trim()) {
          return jsonResult({ status: "error", error: "agentId is required for start." });
        }
        if (input.label !== undefined) {
          return jsonResult({ status: "error", error: "start does not accept label." });
        }
      } else if (action === "send") {
        const hasSessionKey = typeof input.sessionKey === "string" && input.sessionKey.trim();
        const hasLabel = typeof input.label === "string" && input.label.trim();
        if (!hasSessionKey && !hasLabel) {
          return jsonResult({
            status: "error",
            error: "sessionKey or label is required for send.",
          });
        }
        if (input.agentId !== undefined) {
          return jsonResult({ status: "error", error: "send does not accept agentId." });
        }
      }
      const result = await executeAction(
        {
          ...input,
          __deliveryIdempotencyKey: `teammate:${toolCallId}`,
        },
        onUpdate,
      );
      const details =
        result.details && typeof result.details === "object"
          ? (result.details as Record<string, unknown>)
          : {};
      const payload = {
        status: details.status,
        replyId: details.replyId,
        sessionKey: details.sessionKey,
        hopsRemaining: details.hopsRemaining,
        error: details.error,
      };
      const teamChatMessages = Array.isArray(details.teamChatMessages)
        ? details.teamChatMessages
        : [];
      return textResult(JSON.stringify(payload, null, 2), {
        ...payload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
