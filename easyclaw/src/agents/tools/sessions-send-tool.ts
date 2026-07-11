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
  timeoutSeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description: "Deprecated compatibility input; sends always return after acceptance.",
    }),
  ),
});

/**
 * Backward-compatible alias for the unified team-chat runtime.
 *
 * Sends return after canonical acceptance. `timeoutSeconds` remains accepted
 * as an ignored compatibility input; detached wait/ping-pong is intentionally
 * gone.
 */
export function createSessionsSendTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAgentChat = createAgentChatRuntime(options);
  return {
    label: "Session Send",
    name: "sessions_send",
    description:
      "Backward-compatible alias for agent_chat send. Sends through a persistent typed team-chat thread. " +
      "Returns after acceptance; the reply queues back into the calling session when ready. " +
      "Use sessionKey or label for an explicit target, or agentId for the stable pair thread.",
    parameters: SessionsSendToolSchema,
    execute: async (_toolCallId, args, _signal, onUpdate) => {
      const params = args as Record<string, unknown>;
      const unified = await executeAgentChat(
        {
          action: "send",
          sessionKey: params.sessionKey,
          label: params.label,
          agentId: params.agentId,
          message: params.message,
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
      const publicPayload = {
        runId: details.runId,
        status: details.status,
        error: details.error,
        sessionKey: details.sessionKey,
        thread: details.thread,
      };
      return textResult(JSON.stringify(publicPayload, null, 2), {
        ...publicPayload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
