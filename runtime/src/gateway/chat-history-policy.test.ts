import { describe, expect, test } from "vitest";
import {
  CHAT_HISTORY_OVERSIZED_PLACEHOLDER,
  CHAT_HISTORY_TEXT_MAX_CHARS,
  buildOversizedChatHistoryPlaceholder,
  sanitizeChatHistoryMessages,
} from "./chat-history-policy.js";

describe("chat history policy", () => {
  test("drops a sound read's reference to the file, and keeps its text", () => {
    const block = { type: "text", text: "Audio file [audio/wav]: clip.wav" };
    const sound = { path: "/srv/clip.wav", sha256: "00" };
    const [message] = sanitizeChatHistoryMessages([
      { role: "toolResult", toolName: "read", content: [{ ...block, playedSound: sound }] },
    ]);
    expect((message as { content: unknown }).content).toEqual([block]);
  });

  test("applies envelope, display and silent-reply policy in one pass", () => {
    const unchanged = {
      role: "assistant",
      content: [{ type: "text", text: "plain reply" }],
    };
    const input = [
      unchanged,
      {
        role: "user",
        content: "[WhatsApp 2026-01-24 13:36] hello [[reply_to_current]]\n[message_id: 7b8b]",
        usage: { input: 9 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: " NO_REPLY " }],
      },
      {
        role: "assistant",
        text: "visible text",
        content: "NO_REPLY",
      },
    ];

    const result = sanitizeChatHistoryMessages(input) as Array<Record<string, unknown>>;

    expect(result).toHaveLength(3);
    expect(result[0]).toBe(unchanged);
    expect(result[1]).toMatchObject({ role: "user", content: "hello " });
    expect(result[1]).not.toHaveProperty("usage");
    expect(result[2]).toMatchObject({
      role: "assistant",
      text: "visible text",
      content: "NO_REPLY",
    });
  });

  test("a silent reply with reasoning before it is still hidden, and one with a tool call or an image is kept", () => {
    const silentAfterThinking = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Nothing for me to say here.", thinkingSignature: "sig" },
        { type: "text", text: "NO_REPLY" },
      ],
    };
    const silentAfterRedactedThinking = {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: "NO_REPLY" },
      ],
    };
    const silentThenToolCall = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I'll check the file." },
        { type: "text", text: "NO_REPLY" },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "plan.md" } },
      ],
    };
    const silentThenImage = {
      role: "assistant",
      content: [
        { type: "text", text: "NO_REPLY" },
        { type: "image", data: "abcd", mimeType: "image/png" },
      ],
    };
    const reasoningOnly = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Still working." }],
    };
    const reasoningThenVisibleText = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Say it." },
        { type: "text", text: "Done. NO_REPLY" },
      ],
    };

    const result = sanitizeChatHistoryMessages([
      silentAfterThinking,
      silentAfterRedactedThinking,
      silentThenToolCall,
      silentThenImage,
      reasoningOnly,
      reasoningThenVisibleText,
    ]) as Array<Record<string, unknown>>;

    expect(result).toHaveLength(4);
    expect(result[0]?.content).toEqual([
      { type: "thinking", thinking: "I'll check the file." },
      { type: "text", text: "NO_REPLY" },
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "plan.md" } },
    ]);
    const shown = (result[1]?.content ?? []) as Array<{ type: string }>;
    expect(shown.map((block) => block.type)).toEqual(["text", "image"]);
    expect(result[2]?.content).toEqual([{ type: "thinking", thinking: "Still working." }]);
    expect(result[3]?.content).toEqual([
      { type: "thinking", thinking: "Say it." },
      { type: "text", text: "Done. NO_REPLY" },
    ]);
  });

  // A coding harness's reply rows say how many model calls they stand for (none, but for the turn's last row), which the
  // chat needs to count a reply's calls; its turn usage is kept as counts alone, and only on an assistant row.
  test("keeps a harness row's call count and its turn usage as counts, and nothing else of either", () => {
    const turn = { calls: 3, input: 500, output: 70, cacheRead: 9_000, cacheWrite: 0, costUsd: 0.2 };
    const [none, last, forged, onUser] = sanitizeChatHistoryMessages([
      { role: "assistant", content: "a", usage: { input: 0, output: 0, calls: 0, ignored: 9 } },
      { role: "assistant", content: "b", usage: { input: 0, calls: 0 }, harnessTurnUsage: { ...turn, extra: "x" } },
      { role: "assistant", content: "c", harnessTurnUsage: { ...turn, input: "many" } },
      { role: "user", content: "d", harnessTurnUsage: turn },
    ]) as Array<Record<string, unknown>>;

    expect(none?.usage).toEqual({ input: 0, output: 0, calls: 0 });
    expect(last?.harnessTurnUsage).toEqual(turn);
    expect(forged).not.toHaveProperty("harnessTurnUsage");
    expect(onUser).not.toHaveProperty("harnessTurnUsage");
  });

  test("bounds content and retains only safe assistant accounting metadata", () => {
    const longText = "x".repeat(CHAT_HISTORY_TEXT_MAX_CHARS + 1);
    const [message] = sanitizeChatHistoryMessages([
      {
        role: "assistant",
        details: { internal: true },
        usage: {
          input: 12,
          output: Number.POSITIVE_INFINITY,
          ignored: 99,
          cost: { total: 0.25, ignored: 1 },
        },
        cost: { total: 0.5, ignored: 1 },
        content: [
          { type: "text", text: `${longText} [[audio_as_voice]]` },
          { type: "tool_use", partialJson: longText, arguments: longText },
          { type: "thinking", thinking: longText, thinkingSignature: "secret" },
          { type: "image", data: "abcd", mediaType: "image/png" },
        ],
      },
    ]) as Array<Record<string, unknown>>;

    expect(message).not.toHaveProperty("details");
    expect(message.usage).toEqual({ input: 12, cost: { total: 0.25 } });
    expect(message.cost).toEqual({ total: 0.5 });

    const content = message.content as Array<Record<string, unknown>>;
    expect(content[0]?.text).toBe(`${"x".repeat(CHAT_HISTORY_TEXT_MAX_CHARS)}\n...(truncated)...`);
    expect(content[1]?.partialJson).toBe(`${"x".repeat(CHAT_HISTORY_TEXT_MAX_CHARS)}\n...(truncated)...`);
    expect(content[1]?.arguments).toBe(`${"x".repeat(CHAT_HISTORY_TEXT_MAX_CHARS)}\n...(truncated)...`);
    expect(content[2]?.thinking).toBe(`${"x".repeat(CHAT_HISTORY_TEXT_MAX_CHARS)}\n...(truncated)...`);
    expect(content[2]).not.toHaveProperty("thinkingSignature");
    expect(content[3]).toEqual({
      type: "image",
      mediaType: "image/png",
      omitted: true,
      bytes: 4,
    });
  });

  test("filters assistant records hidden by an internal system-entry turn", () => {
    const visible = {
      role: "assistant",
      content: [{ type: "text", text: "visible reply" }],
    };
    const result = sanitizeChatHistoryMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "hidden warm-up reply" }],
        playerOneDisplay: {
          hidden: true,
          reason: "internal-system-entry-turn",
        },
      },
      visible,
    ]);

    expect(result).toEqual([visible]);
  });

  test("builds bounded placeholders without losing cursor identity", () => {
    const placeholder = buildOversizedChatHistoryPlaceholder({
      message: {
        role: "toolResult",
        toolCallId: "call-skills-load",
        toolName: "skills_load",
        isError: false,
        timestamp: 123,
        __playerOne: { id: "message-id", seq: 7, unsafe: "x".repeat(1_000) },
      },
      seq: 8,
      bytes: 999_999,
    });

    expect(placeholder).toEqual({
      role: "toolResult",
      toolCallId: "call-skills-load",
      toolName: "skills_load",
      isError: false,
      timestamp: 123,
      content: [{ type: "text", text: CHAT_HISTORY_OVERSIZED_PLACEHOLDER }],
      __playerOne: {
        id: "message-id",
        seq: 8,
        truncated: true,
        reason: "oversized",
        bytes: 999_999,
      },
    });

    const withoutTimestamp = buildOversizedChatHistoryPlaceholder({
      message: { role: "toolResult" },
      seq: 9,
    });
    // An unpairable legacy tool result remains a visible assistant fallback.
    expect(withoutTimestamp.role).toBe("assistant");
    expect(withoutTimestamp).not.toHaveProperty("timestamp");
  });
});
