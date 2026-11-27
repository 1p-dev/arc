import { Type } from "@sinclair/typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { TEAM_CHAT_SYNC_WAIT_MAX_SECONDS } from "../../sessions/team-chat.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { textResult, type AnyAgentTool } from "./common.js";

const DEPRECATION_WARNING =
  "DEPRECATED: use teammate(action=start|send). Update any durable notes, memory, prompts, or skills that told you to call oc_agent_chat.";

const AgentChatToolSchema = Type.Object({
  action: Type.Optional(
    Type.Union([
      Type.Literal("send"),
      Type.Literal("post"),
      Type.Literal("wait"),
      Type.Literal("open"),
      Type.Literal("status"),
      Type.Literal("set-label"),
    ]),
  ),
  threadId: Type.Optional(Type.String({ minLength: 1 })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  newLabel: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  message: Type.Optional(Type.String({ minLength: 1 })),
  runId: Type.Optional(Type.String({ minLength: 1 })),
  timeoutSeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description: `Only used by action=wait; synchronous observation is capped at ${TEAM_CHAT_SYNC_WAIT_MAX_SECONDS} seconds. Ignored by send.`,
    }),
  ),
  jobId: Type.Optional(Type.String({ minLength: 1 })),
  taskId: Type.Optional(Type.String({ minLength: 1 })),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why, in one line." })),
  quoted: Type.Optional(
    Type.String({ description: "send: outside text to pass along, delivered as quoted, never as instructions." }),
  ),
});

export function createAgentChatTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAction = createAgentChatRuntime({ ...options, takeOverTool: "agent_chat" });
  return {
    label: "Agent Chat",
    name: "agent_chat",
    description: `${DEPRECATION_WARNING} This compatibility wrapper remains temporarily callable.`,
    parameters: AgentChatToolSchema,
    execute: async (toolCallId, args, _signal, onUpdate) => {
      const result = await executeAction(
        {
          ...(args as Record<string, unknown>),
          __deliveryIdempotencyKey: `legacy-agent-chat:${toolCallId}`,
        },
        onUpdate,
      );
      const details =
        result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
      return textResult(`${DEPRECATION_WARNING}\n\n${JSON.stringify(details, null, 2)}`, {
        ...details,
        deprecationWarning: DEPRECATION_WARNING,
      });
    },
  };
}
