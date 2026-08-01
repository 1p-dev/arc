import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import {
  finalizeSystemMessagesForModel,
  SYSTEM_ENTRY_WIRE_STAMP,
} from "../system-message-context.js";
import { queueTrailingTeamChatGuidance } from "./team-chat-guidance.js";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:aa:source",
  toAgentId: "general",
  toSessionKey: "agent:general:subagent:target",
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: true,
};

const model = {
  api: "openai-completions",
  provider: "test",
  id: "test-model",
} as Model<"openai-completions">;

function completedStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    stream.push({ type: "error", reason: message.stopReason, error: message });
  } else {
    stream.push({ type: "done", reason: message.stopReason, message });
  }
  stream.end();
  return stream;
}

describe("trailing team-chat guidance", () => {
  it("queues one canonical typed entry for Pi to drain after the teammate message", () => {
    const steer = vi.fn<(message: AgentMessage) => void>();

    const guidance = queueTrailingTeamChatGuidance(steer, {
      teamChat: incoming,
      idempotencyKey: "delivery-1:team-chat-guidance",
      now: 123,
    });

    expect(steer).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledWith(guidance);
    expect(guidance).toMatchObject({
      role: "user",
      timestamp: 123,
      idempotencyKey: "delivery-1:team-chat-guidance",
      provenance: { kind: "internal_system" },
      openclawSystem: { type: "team-chat-guidance" },
    });
    const content = (guidance as unknown as { content?: string } | undefined)?.content;
    expect(content).toBeTypeOf("string");
    const guidanceText = content ?? "";
    expect(content).toContain('teammate(action="send", sessionKey="agent:main:aa:source"');
    expect(content).toContain(
      'Wording such as "reply with exactly ..." controls only what you say',
    );
    expect(content).toContain("First decide whether the preceding teammate message needs a reply");
    expect(content).toContain("An answer, result, status or completion update");
    expect(content).toContain("never acknowledge, repeat, or return it");
    expect(guidanceText.indexOf("First decide whether")).toBeLessThan(
      guidanceText.indexOf("When a teammate reply is needed"),
    );
    expect(content).toContain("substantive reply only in the teammate message");
    expect(content).toContain("ordinary assistant text before or after the tool call");
    expect(content).toContain("teammate call and accepted send are already visible in chat");
    expect(content).toContain("do not narrate the routing");
    expect(content).toContain("say that you are replying or sending");
    expect(content).toContain("or separately announce the send");
    expect(content).not.toContain("finish without");
    expect(content).not.toContain("end the turn");
  });

  it("does not queue guidance when cadence suppresses it", () => {
    const steer = vi.fn<(message: AgentMessage) => void>();

    expect(
      queueTrailingTeamChatGuidance(steer, {
        teamChat: { ...incoming, replyGuidance: false },
        idempotencyKey: "delivery-2:team-chat-guidance",
      }),
    ).toBeUndefined();
    expect(steer).not.toHaveBeenCalled();
  });

  it("keeps the visible message and rendered typed guidance in one Pi turn", async () => {
    const contexts: Context[] = [];
    const agent = new Agent({
      initialState: { model, tools: [], messages: [] },
      transformContext: async (messages) => finalizeSystemMessagesForModel(messages),
      streamFn: (_model, context) => {
        contexts.push(context);
        return completedStream({
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: 3,
        });
      },
    });
    agent.steeringMode = "all";
    queueTrailingTeamChatGuidance((message) => agent.steer(message), {
      teamChat: incoming,
      idempotencyKey: "delivery-3:team-chat-guidance",
      now: 2,
    });

    await agent.prompt("Reply with exactly 42");

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.messages).toHaveLength(2);
    expect(contexts[0]?.messages[0]).toMatchObject({ role: "user" });
    expect(contexts[0]?.messages[1]).toMatchObject({
      role: "user",
      [SYSTEM_ENTRY_WIRE_STAMP]: true,
    });
    expect(contexts[0]?.messages[1]?.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining('teammate(action="send", sessionKey="agent:main:aa:source"'),
      }),
    ]);
    expect(agent.state.messages).toMatchObject([
      { role: "user" },
      {
        role: "user",
        idempotencyKey: "delivery-3:team-chat-guidance",
        openclawSystem: { type: "team-chat-guidance" },
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
  });
});
