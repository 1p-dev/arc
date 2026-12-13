import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { SCHEDULED_TASK_POST_WIRE_STAMP } from "../sessions/scheduled-task-post.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { buildTeamChatGuidanceSystemEntry } from "../sessions/team-chat.js";
import {
  mergeConsecutiveUserMessages,
  mergeConsecutiveUserTurns,
  sanitizeAnthropicErrorToolResults,
  validateAnthropicTurns,
  validateGeminiTurns,
} from "./pi-embedded-helpers.js";
import {
  finalizeSystemMessagesForModel,
  SYSTEM_ENTRY_WIRE_STAMP,
  TEAM_CHAT_GUIDANCE_WIRE_STAMP,
} from "./system-message-context.js";

function asMessages(messages: unknown[]): AgentMessage[] {
  return messages as AgentMessage[];
}

function makeDualToolUseAssistantContent() {
  return [
    { type: "toolUse", id: "tool-1", name: "test1", input: {} },
    { type: "toolUse", id: "tool-2", name: "test2", input: {} },
    { type: "text", text: "Done" },
  ];
}

function makeDualToolAnthropicTurns(nextUserContent: unknown[]) {
  return asMessages([
    { role: "user", content: [{ type: "text", text: "Use tools" }] },
    {
      role: "assistant",
      content: makeDualToolUseAssistantContent(),
    },
    {
      role: "user",
      content: nextUserContent,
    },
  ]);
}

describe("validate turn edge cases", () => {
  it("returns empty array unchanged", () => {
    expect(validateGeminiTurns([])).toEqual([]);
    expect(validateAnthropicTurns([])).toEqual([]);
  });

  it("returns single message unchanged", () => {
    const geminiMsgs = asMessages([
      {
        role: "user",
        content: "Hello",
      },
    ]);
    const anthropicMsgs = asMessages([
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
    ]);
    expect(validateGeminiTurns(geminiMsgs)).toEqual(geminiMsgs);
    expect(validateAnthropicTurns(anthropicMsgs)).toEqual(anthropicMsgs);
  });
});

describe("validateGeminiTurns", () => {
  it("should leave alternating user/assistant unchanged", () => {
    const msgs = asMessages([
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
      { role: "user", content: "How are you?" },
      { role: "assistant", content: [{ type: "text", text: "Good!" }] },
    ]);
    const result = validateGeminiTurns(msgs);
    expect(result).toHaveLength(4);
    expect(result).toEqual(msgs);
  });

  it("should merge consecutive assistant messages", () => {
    const msgs = asMessages([
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: [{ type: "text", text: "Part 1" }],
        stopReason: "end_turn",
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Part 2" }],
        stopReason: "end_turn",
      },
      { role: "user", content: "How are you?" },
    ]);

    const result = validateGeminiTurns(msgs);

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ role: "user", content: "Hello" });
    expect(result[1].role).toBe("assistant");
    expect((result[1] as { content?: unknown[] }).content).toHaveLength(2);
    expect(result[2]).toEqual({ role: "user", content: "How are you?" });
  });

  it("should preserve metadata from later message when merging", () => {
    const msgs = asMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "Part 1" }],
        usage: { input: 10, output: 5 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Part 2" }],
        usage: { input: 10, output: 10 },
        stopReason: "end_turn",
      },
    ]);

    const result = validateGeminiTurns(msgs);

    expect(result).toHaveLength(1);
    const merged = result[0] as Extract<AgentMessage, { role: "assistant" }>;
    expect(merged.usage).toEqual({ input: 10, output: 10 });
    expect(merged.stopReason).toBe("end_turn");
    expect(merged.content).toHaveLength(2);
  });

  it("should handle toolResult messages without merging", () => {
    const msgs = asMessages([
      { role: "user", content: "Use tool" },
      {
        role: "assistant",
        content: [{ type: "toolUse", id: "tool-1", name: "test", input: {} }],
      },
      {
        role: "toolResult",
        toolUseId: "tool-1",
        content: [{ type: "text", text: "Found data" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here's the answer" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Extra thoughts" }],
      },
      { role: "user", content: "Request 2" },
    ]);

    const result = validateGeminiTurns(msgs);

    // Should merge the consecutive assistants
    expect(result[0].role).toBe("user");
    expect(result[1].role).toBe("assistant");
    expect(result[2].role).toBe("toolResult");
    expect(result[3].role).toBe("assistant");
    expect(result[4].role).toBe("user");
  });
});

describe("validateAnthropicTurns", () => {
  it("should return alternating user/assistant unchanged", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Answer" }],
      },
      { role: "user", content: [{ type: "text", text: "Follow-up" }] },
    ]);
    const result = validateAnthropicTurns(msgs);
    expect(result).toEqual(msgs);
  });

  it("should merge consecutive user messages", () => {
    const msgs = asMessages([
      {
        role: "user",
        content: [{ type: "text", text: "First message" }],
        timestamp: 1000,
      },
      {
        role: "user",
        content: [{ type: "text", text: "Second message" }],
        timestamp: 2000,
      },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
    const content = (result[0] as { content: unknown[] }).content;
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: "text", text: "First message" });
    expect(content[1]).toEqual({ type: "text", text: "Second message" });
    // Should take timestamp from the newer message
    expect((result[0] as { timestamp?: number }).timestamp).toBe(2000);
  });

  it("preserves the teammate and typed-guidance boundary for system-role promotion", () => {
    const guidance = buildTeamChatGuidanceSystemEntry({
      teamChat: {
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:aa:source",
        toAgentId: "general",
        deliveryMode: "wake",
        direction: "incoming",
        replyGuidance: true,
      },
      idempotencyKey: "delivery-1:team-chat-guidance",
    });
    expect(guidance).toBeDefined();
    const rendered = finalizeSystemMessagesForModel(
      asMessages([{ role: "user", content: [{ type: "text", text: "Reply with exactly 42" }] }, guidance]),
    );

    const result = validateAnthropicTurns(rendered);

    expect(result).toHaveLength(2);
    expect(result[0]).not.toHaveProperty(SYSTEM_ENTRY_WIRE_STAMP);
    expect(result[1]).toMatchObject({
      role: "user",
      [SYSTEM_ENTRY_WIRE_STAMP]: true,
      [TEAM_CHAT_GUIDANCE_WIRE_STAMP]: true,
    });
  });

  it("should merge three consecutive user messages", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "One" }] },
      { role: "user", content: [{ type: "text", text: "Two" }] },
      { role: "user", content: [{ type: "text", text: "Three" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    const content = (result[0] as { content: unknown[] }).content;
    expect(content).toHaveLength(3);
  });

  it("keeps newest metadata when merging consecutive users", () => {
    const msgs = asMessages([
      {
        role: "user",
        content: [{ type: "text", text: "Old" }],
        timestamp: 1000,
        attachments: [{ type: "image", url: "old.png" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "New" }],
        timestamp: 2000,
        attachments: [{ type: "image", url: "new.png" }],
        someCustomField: "keep-me",
      } as AgentMessage,
    ]);

    const result = validateAnthropicTurns(msgs) as Extract<AgentMessage, { role: "user" }>[];

    expect(result).toHaveLength(1);
    const merged = result[0];
    expect(merged.timestamp).toBe(2000);
    expect((merged as { attachments?: unknown[] }).attachments).toEqual([{ type: "image", url: "new.png" }]);
    expect((merged as { someCustomField?: string }).someCustomField).toBe("keep-me");
    expect(merged.content).toEqual([
      { type: "text", text: "Old" },
      { type: "text", text: "New" },
    ]);
  });

  it("merges consecutive users with images and preserves order", () => {
    const msgs = asMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "first" },
          { type: "image", url: "img1" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "image", url: "img2" },
          { type: "text", text: "second" },
        ],
      },
    ]);

    const [merged] = validateAnthropicTurns(msgs) as Extract<AgentMessage, { role: "user" }>[];
    expect(merged.content).toEqual([
      { type: "text", text: "first" },
      { type: "image", url: "img1" },
      { type: "image", url: "img2" },
      { type: "text", text: "second" },
    ]);
  });

  it("should not merge consecutive assistant messages", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Answer 1" }],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Answer 2" }],
      },
    ]);

    const result = validateAnthropicTurns(msgs);

    // validateAnthropicTurns only merges user messages, not assistant
    expect(result).toHaveLength(3);
  });

  it("should handle mixed scenario with steering messages", () => {
    // Simulates: user asks -> assistant errors -> steering user message injected
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Original question" }] },
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "Overloaded",
      },
      {
        role: "user",
        content: [{ type: "text", text: "Steering: try again" }],
      },
      { role: "user", content: [{ type: "text", text: "Another follow-up" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    // The two consecutive user messages at the end should be merged
    expect(result).toHaveLength(3);
    expect(result[0].role).toBe("user");
    expect(result[1].role).toBe("assistant");
    expect(result[2].role).toBe("user");
    const lastContent = (result[2] as { content: unknown[] }).content;
    expect(lastContent).toHaveLength(2);
  });
});

describe("mergeConsecutiveUserTurns", () => {
  it("keeps newest metadata while merging content", () => {
    const previous = {
      role: "user",
      content: [{ type: "text", text: "before" }],
      timestamp: 1000,
      attachments: [{ type: "image", url: "old.png" }],
    } as Extract<AgentMessage, { role: "user" }>;
    const current = {
      role: "user",
      content: [{ type: "text", text: "after" }],
      timestamp: 2000,
      attachments: [{ type: "image", url: "new.png" }],
      someCustomField: "keep-me",
    } as Extract<AgentMessage, { role: "user" }>;

    const merged = mergeConsecutiveUserTurns(previous, current);

    expect(merged.content).toEqual([
      { type: "text", text: "before" },
      { type: "text", text: "after" },
    ]);
    expect((merged as { attachments?: unknown[] }).attachments).toEqual([{ type: "image", url: "new.png" }]);
    expect((merged as { someCustomField?: string }).someCustomField).toBe("keep-me");
    expect(merged.timestamp).toBe(2000);
  });

  it("backfills timestamp from earlier message when missing", () => {
    const previous = {
      role: "user",
      content: [{ type: "text", text: "before" }],
      timestamp: 1000,
    } as Extract<AgentMessage, { role: "user" }>;
    const current = {
      role: "user",
      content: [{ type: "text", text: "after" }],
    } as Extract<AgentMessage, { role: "user" }>;

    const merged = mergeConsecutiveUserTurns(previous, current);

    expect(merged.timestamp).toBe(1000);
  });
});

// A message's content is `string | Block[]`, and both mergers used to keep the
// array case alone, so a string-content neighbour was deleted from the payload
// without a trace (old tracker #695). String content is the ordinary case:
// buildSystemEntryMessage stores every typed system entry's text as a string,
// and so does a stored user turn.
describe("mergeConsecutiveUserMessages", () => {
  it("merges a run of user messages as validateAnthropicTurns does", () => {
    const messages = asMessages([
      { role: "user", content: "time entry" },
      { role: "user", content: "opening" },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
    ]);
    const merged = mergeConsecutiveUserMessages(messages);
    expect(merged).toEqual(validateAnthropicTurns(messages));
    expect(merged).toHaveLength(2);
  });

  it("keeps a message it is told to keep apart, on either side of the run", () => {
    const messages = asMessages([
      { role: "user", content: "time entry" },
      { role: "user", content: "opening" },
      { role: "user", content: "ephemeral tail" },
    ]);
    const merged = mergeConsecutiveUserMessages(messages, {
      keepApart: (message) => (message as { content?: unknown }).content === "ephemeral tail",
    });
    expect(merged).toHaveLength(2);
    expect((merged[1] as { content?: unknown }).content).toBe("ephemeral tail");
  });

  it("returns its input when nothing merges", () => {
    const messages = asMessages([
      { role: "user", content: "opening" },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      { role: "user", content: "follow-up" },
    ]);
    expect(mergeConsecutiveUserMessages(messages)).toBe(messages);
  });

  it("refuses to merge projected scheduled-task posts with owner turns or stamped system entries", () => {
    const scheduledPost = {
      role: "user",
      content: [
        {
          type: "text",
          text: '[Scheduled task output]\n<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\nbody\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>',
        },
      ],
      [SCHEDULED_TASK_POST_WIRE_STAMP]: true,
    };
    const ownerTurn = { role: "user", content: [{ type: "text", text: "owner ask" }] };
    const stampedSystem = {
      role: "user",
      content: [{ type: "text", text: "[System message]\n\nNotice" }],
      [SYSTEM_ENTRY_WIRE_STAMP]: true,
    };

    const withOwner = mergeConsecutiveUserMessages(asMessages([scheduledPost, ownerTurn]));
    expect(withOwner).toHaveLength(2);
    expect((withOwner[0] as Record<string, unknown>)[SCHEDULED_TASK_POST_WIRE_STAMP]).toBe(true);
    expect((withOwner[1] as Record<string, unknown>)[SCHEDULED_TASK_POST_WIRE_STAMP]).toBeUndefined();

    const withSystem = mergeConsecutiveUserMessages(asMessages([scheduledPost, stampedSystem]));
    expect(withSystem).toHaveLength(2);
    expect((withSystem[0] as Record<string, unknown>)[SYSTEM_ENTRY_WIRE_STAMP]).toBeUndefined();
    expect((withSystem[1] as Record<string, unknown>)[SYSTEM_ENTRY_WIRE_STAMP]).toBe(true);
  });
});

describe("consecutive-turn merges keep string content", () => {
  it("keeps both texts when a string user message precedes a block one", () => {
    const msgs = asMessages([
      { role: "user", content: "spoken instructions", timestamp: 1000 },
      { role: "user", content: [{ type: "text", text: "typed follow-up" }], timestamp: 2000 },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    expect((result[0] as { content: unknown }).content).toEqual([
      { type: "text", text: "spoken instructions" },
      { type: "text", text: "typed follow-up" },
    ]);
  });

  it("keeps both texts when a block user message precedes a string one", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "typed question" }], timestamp: 1000 },
      { role: "user", content: "spoken answer", timestamp: 2000 },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    expect((result[0] as { content: unknown }).content).toEqual([
      { type: "text", text: "typed question" },
      { type: "text", text: "spoken answer" },
    ]);
  });

  // The tail of a phone turn as the model saw it: a typed call marker carrying
  // the call instructions (string), the inbound time context the custom record
  // becomes (blocks), and the caller's own words (string). Merged by the old
  // code, the survivor held the timestamp alone and wore the caller's label, so
  // the model had nothing to answer and replied to the utterance before it.
  it("keeps all three texts of the telephony tail, in order", () => {
    const callMarker = buildSystemEntryMessage({
      type: "system-notice",
      text: "Voice call started. Keep replies short and speakable.",
      data: { source: "voice", event: "call-started" },
      now: 1000,
    });
    const msgs = asMessages([
      callMarker,
      {
        role: "user",
        content: [{ type: "text", text: "[system] time: 8:07:57pm 3/Sep/2026 UTC [/system]" }],
        timestamp: 2000,
      },
      {
        role: "user",
        content: "Hello, I would like to book a table for four.",
        timestamp: 3000,
      },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    const texts = ((result[0] as { content: { text?: string }[] }).content ?? []).map((block) => block.text);
    expect(texts).toEqual([
      expect.stringContaining("Voice call started."),
      "[system] time: 8:07:57pm 3/Sep/2026 UTC [/system]",
      "Hello, I would like to book a table for four.",
    ]);
  });

  it("keeps the assistant's string content on the Gemini path", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Question" }] },
      { role: "assistant", content: "plain reply" },
      { role: "assistant", content: [{ type: "text", text: "block reply" }] },
    ]);

    const result = validateGeminiTurns(msgs);

    expect(result).toHaveLength(2);
    expect((result[1] as { content: unknown }).content).toEqual([
      { type: "text", text: "plain reply" },
      { type: "text", text: "block reply" },
    ]);
  });

  // The metadata rule the fix keeps: the survivor is described by the entry
  // that arrived LAST, while its content reads oldest first.
  it("carries the later typed entry's metadata when both sides are typed entries", () => {
    const first = buildSystemEntryMessage({
      type: "gateway-restart",
      text: "The gateway restarted.",
      now: 1000,
    });
    const second = buildSystemEntryMessage({
      type: "compaction",
      text: "History was compacted.",
      now: 2000,
    });

    const merged = mergeConsecutiveUserTurns(
      first as unknown as Extract<AgentMessage, { role: "user" }>,
      second as unknown as Extract<AgentMessage, { role: "user" }>,
    );

    expect((merged as { playerOneSystem?: { type?: string } }).playerOneSystem?.type).toBe("compaction");
    expect(merged.timestamp).toBe(2000);
    const texts = ((merged as { content: { text?: string }[] }).content ?? []).map((block) => block.text);
    expect(texts).toEqual([
      expect.stringContaining("The gateway restarted."),
      expect.stringContaining("History was compacted."),
    ]);
  });

  it("contributes nothing for an empty string or an absent content", () => {
    const msgs = asMessages([
      { role: "user", content: "" },
      { role: "user" },
      { role: "user", content: [{ type: "text", text: "the only text" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(1);
    expect((result[0] as { content: unknown }).content).toEqual([{ type: "text", text: "the only text" }]);
  });
});

describe("validateAnthropicTurns strips dangling tool_use blocks", () => {
  it("should strip tool_use blocks without matching tool_result", () => {
    // Simulates: user asks -> assistant has tool_use -> user responds without tool_result
    // This happens after compaction trims history
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Use tool" }] },
      {
        role: "assistant",
        content: [
          { type: "toolUse", id: "tool-1", name: "test", input: {} },
          { type: "text", text: "I'll check that" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    // The dangling tool_use should be stripped, but text content preserved
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    expect(assistantContent).toEqual([{ type: "text", text: "I'll check that" }]);
  });

  it("should preserve tool_use blocks with matching tool_result", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Use tool" }] },
      {
        role: "assistant",
        content: [
          { type: "toolUse", id: "tool-1", name: "test", input: {} },
          { type: "text", text: "Here's result" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "toolResult", toolUseId: "tool-1", content: [{ type: "text", text: "Result" }] },
          { type: "text", text: "Thanks" },
        ],
      },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    // tool_use should be preserved because matching tool_result exists
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    expect(assistantContent).toEqual([
      { type: "toolUse", id: "tool-1", name: "test", input: {} },
      { type: "text", text: "Here's result" },
    ]);
  });

  it("should insert fallback text when all content would be removed", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Use tool" }] },
      {
        role: "assistant",
        content: [{ type: "toolUse", id: "tool-1", name: "test", input: {} }],
      },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    // Should insert fallback text since all content would be removed
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    expect(assistantContent).toEqual([{ type: "text", text: "[tool calls omitted]" }]);
  });

  it("should handle multiple dangling tool_use blocks", () => {
    const msgs = makeDualToolAnthropicTurns([{ type: "text", text: "OK" }]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    // Only text content should remain
    expect(assistantContent).toEqual([{ type: "text", text: "Done" }]);
  });

  it("should handle mixed tool_use with some having matching tool_result", () => {
    const msgs = makeDualToolAnthropicTurns([
      {
        type: "toolResult",
        toolUseId: "tool-1",
        content: [{ type: "text", text: "Result 1" }],
      },
      { type: "text", text: "Thanks" },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    // tool-1 should be preserved (has matching tool_result), tool-2 stripped, text preserved
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    expect(assistantContent).toEqual([
      { type: "toolUse", id: "tool-1", name: "test1", input: {} },
      { type: "text", text: "Done" },
    ]);
  });

  it("should not modify messages when next is not user", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "Use tool" }] },
      {
        role: "assistant",
        content: [{ type: "toolUse", id: "tool-1", name: "test", input: {} }],
      },
      // Next is assistant, not user - should not strip
      { role: "assistant", content: [{ type: "text", text: "Continue" }] },
    ]);

    const result = validateAnthropicTurns(msgs);

    expect(result).toHaveLength(3);
    // Original tool_use should be preserved
    const assistantContent = (result[1] as { content?: unknown[] }).content;
    expect(assistantContent).toEqual([{ type: "toolUse", id: "tool-1", name: "test", input: {} }]);
  });

  it("is replay-safe across repeated validation passes", () => {
    const msgs = makeDualToolAnthropicTurns([
      {
        type: "toolResult",
        toolUseId: "tool-1",
        content: [{ type: "text", text: "Result 1" }],
      },
    ]);

    const firstPass = validateAnthropicTurns(msgs);
    const secondPass = validateAnthropicTurns(firstPass);

    expect(secondPass).toEqual(firstPass);
  });

  it("does not crash when assistant content is non-array", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "Use tool" }] },
      {
        role: "assistant",
        content: "legacy-content",
      },
      { role: "user", content: [{ type: "text", text: "Thanks" }] },
    ] as unknown as AgentMessage[];

    expect(() => validateAnthropicTurns(msgs)).not.toThrow();
    const result = validateAnthropicTurns(msgs);
    expect(result).toHaveLength(3);
  });
});

describe("sanitizeAnthropicErrorToolResults", () => {
  function makeErrorToolResult(overrides: Record<string, unknown>): AgentMessage {
    return {
      role: "toolResult",
      toolCallId: "toolu_1",
      toolName: "camera_snap",
      isError: true,
      content: [{ type: "text", text: "camera reported an error" }],
      timestamp: 1,
      ...overrides,
    } as unknown as AgentMessage;
  }

  it("clears the error flag and marks the failure when an error result carries an image", () => {
    const msgs = asMessages([
      { role: "user", content: [{ type: "text", text: "take a photo" }] },
      makeErrorToolResult({
        content: [
          { type: "text", text: "camera reported an error" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
      }),
    ]);

    const result = sanitizeAnthropicErrorToolResults(msgs);

    expect(result[1]).toMatchObject({
      isError: false,
      content: [
        { type: "text", text: "[tool error]" },
        { type: "text", text: "camera reported an error" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    });
  });

  it("clears the error flag when an error result carries loaded tool names", () => {
    const msgs = asMessages([
      makeErrorToolResult({
        toolName: "calendar_create",
        addedToolNames: ["calendar_create", "reminder_create"],
        content: [{ type: "text", text: "no calendar is configured" }],
      }),
    ]);

    const result = sanitizeAnthropicErrorToolResults(msgs);

    expect(result[0]).toMatchObject({
      isError: false,
      addedToolNames: ["calendar_create", "reminder_create"],
      content: [
        { type: "text", text: "[tool error]" },
        { type: "text", text: "no calendar is configured" },
      ],
    });
  });

  it("leaves a text-only error result untouched", () => {
    const msgs = asMessages([makeErrorToolResult({})]);

    expect(sanitizeAnthropicErrorToolResults(msgs)).toBe(msgs);
  });

  it("leaves a successful result carrying an image untouched", () => {
    const msgs = asMessages([
      makeErrorToolResult({
        isError: false,
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      }),
    ]);

    expect(sanitizeAnthropicErrorToolResults(msgs)).toBe(msgs);
  });

  it("leaves a successful result carrying loaded tool names untouched", () => {
    const msgs = asMessages([makeErrorToolResult({ isError: false, addedToolNames: ["calendar_create"] })]);

    expect(sanitizeAnthropicErrorToolResults(msgs)).toBe(msgs);
  });

  it("is replay-safe across repeated passes", () => {
    const msgs = asMessages([
      makeErrorToolResult({
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      }),
    ]);

    const firstPass = sanitizeAnthropicErrorToolResults(msgs);
    const secondPass = sanitizeAnthropicErrorToolResults(firstPass);

    expect(secondPass).toBe(firstPass);
  });

  it("does not crash when an error result has non-array content", () => {
    const msgs = asMessages([makeErrorToolResult({ content: "legacy-content", addedToolNames: ["calendar_create"] })]);

    const result = sanitizeAnthropicErrorToolResults(msgs);

    expect(result[0]).toMatchObject({ isError: false, content: "legacy-content" });
  });
});
