import { Type } from "@sinclair/typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import type { AnyAgentTool } from "./common.js";
import { textResult } from "./common.js";

const SessionsSendToolSchema = Type.Object({
  sessionKey: Type.Optional(Type.String()),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  message: Type.String(),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
});

/**
 * Backward-compatible alias for the unified team-chat runtime.
 *
 * `timeoutSeconds=0` remains fire-and-forget. Positive or omitted timeouts
 * wait for the exactly correlated reply. The detached internal ping-pong flow
 * is intentionally gone; external channel targets still use the announce leg.
 */
export function createSessionsSendTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAgentChat = createAgentChatRuntime(options);
  return {
    label: "Session Send",
    name: "sessions_send",
    description:
      "Backward-compatible alias for agent_chat send. Sends through a persistent typed team-chat thread. " +
      "Use sessionKey or label for an explicit target, or agentId for the stable pair thread.",
    parameters: SessionsSendToolSchema,
    execute: async (_toolCallId, args, _signal, onUpdate) => {
      const params = args as Record<string, unknown>;
      const timeoutSeconds =
        typeof params.timeoutSeconds === "number" && Number.isFinite(params.timeoutSeconds)
          ? Math.max(0, params.timeoutSeconds)
          : 30;
      const unified = await executeAgentChat(
        {
          action: "send",
          sessionKey: params.sessionKey,
          label: params.label,
          agentId: params.agentId,
          message: params.message,
          timeoutSeconds,
          wait: timeoutSeconds !== 0,
        },
        onUpdate,
      );
      const details =
        unified.details && typeof unified.details === "object"
          ? (unified.details as Record<string, unknown>)
          : {};
      const teamChatMessages = Array.isArray(details.teamChatMessages)
        ? details.teamChatMessages
        : [];
      const teamChatReplyPersisted = teamChatMessages.some((descriptor) => {
        if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
          return false;
        }
        const teamChat = (descriptor as { teamChat?: unknown }).teamChat;
        return (
          Boolean(teamChat) &&
          typeof teamChat === "object" &&
          !Array.isArray(teamChat) &&
          (teamChat as { direction?: unknown }).direction === "incoming"
        );
      });
      const publicPayload = {
        runId: details.runId,
        status: details.status,
        reply: details.reply,
        ...(teamChatReplyPersisted ? { teamChatReplyPersisted: true } : {}),
        error: details.error,
        sessionKey: details.sessionKey,
        thread: details.thread,
        delivery: { status: "pending", mode: "announce" },
      };
      return textResult(JSON.stringify(publicPayload, null, 2), {
        ...publicPayload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
