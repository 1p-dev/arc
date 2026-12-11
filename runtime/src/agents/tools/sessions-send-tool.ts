import { Type } from "@sinclair/typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import type { AnyAgentTool } from "./common.js";
import { textResult } from "./common.js";

const DEPRECATION_WARNING =
  "DEPRECATED: use teammate(action=start|send). Update any durable notes, memory, prompts, or skills that told you to call oc_sessions_send.";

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
  const executeAgentChat = createAgentChatRuntime({
    ...options,
    fenceOutsideTurnToTree: true,
  });
  return {
    label: "Session Send",
    name: "sessions_send",
    description: `${DEPRECATION_WARNING} This compatibility wrapper remains temporarily callable.`,
    parameters: SessionsSendToolSchema,
    execute: async (toolCallId, args, _signal, onUpdate) => {
      const params = args as Record<string, unknown>;
      const unified = await executeAgentChat(
        {
          action: "send",
          sessionKey: params.sessionKey,
          label: params.label,
          agentId: params.agentId,
          message: params.message,
          __deliveryIdempotencyKey: `legacy-sessions-send:${toolCallId}`,
        },
        onUpdate,
      );
      const details =
        unified.details && typeof unified.details === "object" ? (unified.details as Record<string, unknown>) : {};
      const teamChatMessages = Array.isArray(details.teamChatMessages) ? details.teamChatMessages : [];
      const publicPayload = {
        deprecationWarning: DEPRECATION_WARNING,
        runId: details.runId,
        replyId: details.replyId,
        deliveryId: details.deliveryId,
        status: details.status,
        error: details.error,
        sessionKey: details.sessionKey,
        thread: details.thread,
      };
      return textResult(`${DEPRECATION_WARNING}\n\n${JSON.stringify(publicPayload, null, 2)}`, {
        ...publicPayload,
        ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
      });
    },
  };
}
