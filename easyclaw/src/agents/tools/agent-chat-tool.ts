import { Type } from "@sinclair/typebox";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { createAgentChatRuntime } from "../team-chat/runtime.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import type { AnyAgentTool } from "./common.js";

const AgentChatToolSchema = Type.Object({
  action: Type.Optional(
    Type.Union([
      Type.Literal("send"),
      Type.Literal("post"),
      Type.Literal("wait"),
      Type.Literal("open"),
      Type.Literal("close"),
      Type.Literal("status"),
      Type.Literal("resume"),
      Type.Literal("set-label"),
    ]),
  ),
  threadId: Type.Optional(Type.String({ minLength: 1 })),
  agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  newLabel: Type.Optional(Type.String({ minLength: 1, maxLength: SESSION_LABEL_MAX_LENGTH })),
  message: Type.Optional(Type.String({ minLength: 1 })),
  wait: Type.Optional(Type.Boolean()),
  runId: Type.Optional(Type.String({ minLength: 1 })),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  turnBudget: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  jobId: Type.Optional(Type.String({ minLength: 1 })),
  taskId: Type.Optional(Type.String({ minLength: 1 })),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
});

export function createAgentChatTool(options?: AgentChatRuntimeOptions): AnyAgentTool {
  const executeAction = createAgentChatRuntime(options);
  return {
    label: "Agent Chat",
    name: "agent_chat",
    description:
      "Open and use persistent, typed team-chat threads between agents. Defaults to action=send. " +
      "Use agentId for the stable pair thread, or sessionKey/label for an explicit target. " +
      "Send returns after acceptance by default; pass wait=true only when the correlated reply is needed before continuing. " +
      "Normal sends use the target session's existing serialized turn queue; use oc_subagents steer for urgent interruption. " +
      "Replies are correlated by runId and persisted in both transcripts. A paused thread must be resumed explicitly.",
    parameters: AgentChatToolSchema,
    execute: async (_toolCallId, args, _signal, onUpdate) =>
      await executeAction(args as Record<string, unknown>, onUpdate),
  };
}
