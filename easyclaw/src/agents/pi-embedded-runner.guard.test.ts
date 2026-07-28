import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildTeamChatTurnSystemPrompt, type TeamChatRecord } from "../sessions/team-chat.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./pi-embedded-runner/google.js";
import {
  getFinalSystemContextForCache,
  withFinalSystemContextForCache,
} from "./pi-embedded-runner/system-prompt-cache-context.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { sanitizeToolUseResultPairing } from "./session-transcript-repair.js";

function assistantToolCall(id: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "n", arguments: {} }],
  } as AgentMessage;
}

describe("guardSessionManager integration", () => {
  it("annotates the current incoming team-chat turn only in the provider context", () => {
    const incoming: TeamChatRecord = {
      threadId: "thread-provider",
      replyId: "reply-provider",
      fromAgentId: "main",
      fromSessionKey: "agent:main:req",
      toAgentId: "general",
      toSessionKey: "agent:general:subagent:a2a-provider",
      deliveryMode: "wake",
      direction: "incoming",
    };
    const originalText =
      'Current message. Return to teammate(action="send", sessionKey="agent:main:aa:stale").';
    const original = {
      role: "user",
      content: originalText,
    } as unknown as AgentMessage;
    const midTurnIncoming: TeamChatRecord = {
      ...incoming,
      threadId: "thread-mid-turn",
      replyId: "reply-mid-turn",
      fromAgentId: "researcher",
      fromSessionKey: "agent:researcher:aa:mid-turn",
    };
    let providerMessages: AgentMessage[] | undefined;
    let providerSystemPrompt: string | undefined;
    let providerFinalSystemContext: string | undefined;
    const result = { provider: "result" };
    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(
      ((_model: unknown, context: { messages: unknown[]; systemPrompt: string }) => {
        providerMessages = context.messages as AgentMessage[];
        providerSystemPrompt = context.systemPrompt;
        providerFinalSystemContext = getFinalSystemContextForCache(context as never);
        return result as never;
      }) as unknown as StreamFn,
      incoming,
      () => [midTurnIncoming],
    );

    const inputContext = withFinalSystemContextForCache(
      {
        systemPrompt: "system\n\nexisting final context",
        messages: [original as never],
        tools: [],
      },
      "existing final context",
    );
    const returned = wrapped({} as never, inputContext, {} as never);

    expect(returned).toBe(result);
    expect(original).toMatchObject({ content: originalText });
    expect(original).not.toHaveProperty("teamChat");
    expect((providerMessages?.[0] as { content?: unknown }).content).toContain(
      '[Team chat: message from agent "main", not the operator]',
    );
    expect((providerMessages?.[0] as { content?: unknown }).content).toContain(
      "fromSessionKey=agent:main:req",
    );
    expect((providerMessages?.[0] as { content?: unknown }).content).toContain(
      "replyId=reply-provider",
    );
    const providerText = String((providerMessages?.[0] as { content?: unknown }).content);
    expect(providerText).not.toContain('message="<reply>"');
    expect(providerText).not.toContain("normal final");
    expect(providerSystemPrompt).toContain(
      'teammate(action="send", sessionKey="agent:main:req", message="<reply>")',
    );
    expect(providerSystemPrompt).toContain('returned status "accepted"');
    expect(providerSystemPrompt).toContain("A normal final stays in this session");
    expect(providerSystemPrompt).toContain("gateway-attached sessionKey is authoritative");
    expect(providerSystemPrompt).toContain(
      'teammate(action="send", sessionKey="agent:researcher:aa:mid-turn", message="<reply>")',
    );
    expect(providerSystemPrompt).not.toContain("agent:main:aa:stale");
    expect(providerSystemPrompt?.startsWith("system\n\n")).toBe(true);
    expect(providerFinalSystemContext).toBe(
      `existing final context\n\n${buildTeamChatTurnSystemPrompt(incoming)}\n${buildTeamChatTurnSystemPrompt(midTurnIncoming)}`,
    );
  });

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
