import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { buildTeamChatGuidanceSystemEntry, type TeamChatRecord } from "../sessions/team-chat.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { sanitizeToolUseResultPairing } from "./session-transcript-repair.js";

function assistantToolCall(id: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "n", arguments: {} }],
  } as AgentMessage;
}

describe("guardSessionManager integration", () => {
  it("persists client correlation metadata without changing message text", () => {
    const sm = guardSessionManager(SessionManager.inMemory(), {
      clientMessageId: "send-clean-1",
    });
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    const incoming = { role: "user", content: "clean user text" } as AgentMessage;

    appendMessage(incoming);

    const persisted = sm.getEntries().find((entry) => entry.type === "message") as
      | { message?: AgentMessage & { clientMessageId?: string } }
      | undefined;
    expect(incoming).not.toHaveProperty("clientMessageId");
    expect(persisted?.message).toMatchObject({
      role: "user",
      content: "clean user text",
      clientMessageId: "send-clean-1",
    });
  });

  it("persists reply-to metadata without changing the in-memory user message", () => {
    const sm = guardSessionManager(SessionManager.inMemory(), {
      replyToMessage: true,
    });
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    const incoming = { role: "user", content: "clean reply text" } as AgentMessage;

    appendMessage(incoming);

    const persisted = sm.getEntries().find((entry) => entry.type === "message") as
      | { message?: AgentMessage & { replyToMessage?: boolean } }
      | undefined;
    expect(incoming).not.toHaveProperty("replyToMessage");
    expect(persisted?.message).toMatchObject({
      role: "user",
      content: "clean reply text",
      replyToMessage: true,
    });
  });

  it("persists synthetic toolResult before subsequent assistant message", () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;

    appendMessage(assistantToolCall("call_1"));
    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "followup" }],
    } as AgentMessage);

    const messages = sm
      .getEntries()
      .filter((e) => e.type === "message")
      .map((e) => (e as { message: AgentMessage }).message);

    expect(messages.map((m) => m.role)).toEqual(["assistant", "toolResult", "assistant"]);
    expect((messages[1] as { toolCallId?: string }).toolCallId).toBe("call_1");
    expect(sanitizeToolUseResultPairing(messages).map((m) => m.role)).toEqual([
      "assistant",
      "toolResult",
      "assistant",
    ]);
  });

  it("persists typed team chat records from tool details next to the tool result", () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    const outgoing: TeamChatRecord = {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-1",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "run-1",
    };

    appendMessage(assistantToolCall("call_1"));
    appendMessage({
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "oc_agent_chat",
      content: [{ type: "text", text: "Delivered" }],
      details: {
        status: "completed",
        teamChatMessages: [
          {
            message: "Please inspect this.",
            teamChat: outgoing,
            provenance: { kind: "inter_session", sourceTool: "oc_agent_chat" },
          },
          {
            message: "I found it.",
            teamChat: {
              ...outgoing,
              fromAgentId: "researcher",
              fromSessionKey: outgoing.toSessionKey,
              toAgentId: "main",
              toSessionKey: "agent:main:main",
              direction: "incoming",
            },
          },
        ],
      },
    } as AgentMessage);

    const messages = sm
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
      "user",
      "user",
    ]);
    expect((messages[1] as unknown as { details?: unknown }).details).toEqual({
      status: "completed",
    });
    expect(messages[2]).toMatchObject({
      content: "Please inspect this.",
      teamChat: outgoing,
      provenance: { kind: "inter_session", sourceTool: "oc_agent_chat" },
    });
    expect(messages[3]).toMatchObject({
      content: "I found it.",
      teamChat: { direction: "incoming", fromAgentId: "researcher" },
    });
  });

  it("tags only the incoming user turn and never assistant history", () => {
    const incoming: TeamChatRecord = {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-1",
      deliveryMode: "wake",
      direction: "incoming",
    };
    const sm = guardSessionManager(SessionManager.inMemory(), {
      teamChat: {
        record: incoming,
        captureReply: true,
        runId: "run-1",
        sessionKey: incoming.toSessionKey,
      },
    });
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    appendMessage({ role: "user", content: "Question" } as AgentMessage);
    appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Answer" }],
      stopReason: "stop",
    } as AgentMessage);

    const messages = sm
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message);
    expect(messages[0]).toMatchObject({ teamChat: incoming });
    expect(messages[1]).not.toHaveProperty("teamChat");
  });

  it("does not decorate typed team-chat guidance as the visible incoming turn", () => {
    const incoming: TeamChatRecord = {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-1",
      deliveryMode: "wake",
      direction: "incoming",
      replyGuidance: true,
    };
    const sm = guardSessionManager(SessionManager.inMemory(), {
      clientMessageId: "delivery-1",
      replyToMessage: true,
      inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey },
      teamChat: { record: incoming },
    });
    const guidance = buildTeamChatGuidanceSystemEntry({
      teamChat: incoming,
      idempotencyKey: "delivery-1:team-chat-guidance",
    });
    expect(guidance).toBeDefined();

    sm.appendMessage(guidance as never);

    const persisted = sm.getEntries().find((entry) => entry.type === "message");
    expect(persisted).toMatchObject({
      type: "message",
      message: {
        idempotencyKey: "delivery-1:team-chat-guidance",
        provenance: { kind: "internal_system" },
        openclawSystem: { type: "team-chat-guidance" },
      },
    });
    expect(persisted).not.toHaveProperty("message.clientMessageId");
    expect(persisted).not.toHaveProperty("message.replyToMessage");
    expect(persisted).not.toHaveProperty("message.teamChat");
  });

  it("strips a copied model-only team-chat envelope before persistence", () => {
    const sm = guardSessionManager(SessionManager.inMemory());
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    appendMessage({
      role: "assistant",
      content: [
        {
          type: "text",
          text: '[Team chat: you sent this to agent "researcher"]\n[thread=thread-1 run=invented]\n\nSubstantive reply',
        },
      ],
      stopReason: "stop",
    } as AgentMessage);

    const persisted = sm.getEntries().find((entry) => entry.type === "message") as
      | { message?: AgentMessage }
      | undefined;
    expect(persisted?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Substantive reply" }],
    });
  });
});
