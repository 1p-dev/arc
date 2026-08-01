import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import {
  annotateLatestIncomingTeamChatMessageForModel,
  wrapStreamFnAnnotateIncomingTeamChat,
} from "./team-chat-model-context.js";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:aa:source",
  toAgentId: "general",
  toSessionKey: "agent:general:subagent:target",
  deliveryMode: "wake",
  direction: "incoming",
};

function firstText(message: AgentMessage | undefined): string | undefined {
  const content = (message as unknown as { content?: unknown })?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const block = content[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : undefined;
}

describe("team-chat model context", () => {
  it("marks only the provider copy of the current teammate message", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Reply with exactly 42" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Send the reply with teammate" }],
        provenance: { kind: "internal_system" },
      },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, incoming);

    expect(firstText(annotated[0])).toBe(
      '[Team chat: message from agent "main", not the operator]\n\nReply with exactly 42',
    );
    expect(firstText(annotated[1])).toBe("Send the reply with teammate");
    expect(firstText(messages[0])).toBe("Reply with exactly 42");
    expect(annotated).not.toBe(messages);
  });

  it("keeps the marker when full reply guidance is cadence-suppressed", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Second teammate message" }],
      },
    ] as AgentMessage[];

    const annotated = annotateLatestIncomingTeamChatMessageForModel(messages, {
      ...incoming,
      replyGuidance: false,
    });

    expect(firstText(annotated[0])).toContain(
      '[Team chat: message from agent "main", not the operator]',
    );
    expect(firstText(messages[0])).toBe("Second teammate message");
  });

  it("applies the marker at the embedded provider boundary", async () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Provider-bound teammate message" }],
      },
    ] as AgentMessage[];
    const baseFn = vi.fn((_model: unknown, _context: unknown, _options: unknown) => ({
      async result() {
        return { role: "assistant", content: [] };
      },
      async *[Symbol.asyncIterator]() {},
    }));
    const wrapped = wrapStreamFnAnnotateIncomingTeamChat(baseFn as never, {
      ...incoming,
      replyGuidance: false,
    });

    await Promise.resolve(wrapped({} as never, { messages } as never, {} as never));

    const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[] };
    expect(firstText(context.messages[0])).toContain(
      '[Team chat: message from agent "main", not the operator]',
    );
    expect(firstText(messages[0])).toBe("Provider-bound teammate message");
  });
});
