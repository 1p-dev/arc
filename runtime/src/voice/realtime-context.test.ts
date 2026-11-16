import { describe, expect, it } from "vitest";
import {
  buildRealtimeVoiceContext,
  chatMessageForVoice,
  RECENT_CHAT_MAX_CHARS,
  RECENT_CHAT_MESSAGE_MAX_CHARS,
  RECENT_CHAT_MESSAGES,
  RECENT_CHAT_SUMMARY_MAX_CHARS,
} from "./realtime-context.js";

const user = (text: string) => ({ role: "user", content: text });
const agent = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });

describe("what a Fast voice call is given of its chat (Frank, 2026-11-16)", () => {
  it("keeps what was said: the operator's messages and the agent's answers", () => {
    expect(chatMessageForVoice(user("Book the dentist."))).toEqual({ role: "user", text: "Book the dentist." });
    expect(chatMessageForVoice(agent("Booked."))).toEqual({ role: "assistant", text: "Booked." });
    expect(
      chatMessageForVoice({
        role: "user",
        content: [
          { type: "text", text: "Hi" },
          { type: "image", data: "…" },
        ],
      }),
    ).toEqual({ role: "user", text: "Hi" });
  });

  it("leaves out tool steps, the progress notes beside them, tool results and system entries", () => {
    const step = {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check the calendar." },
        { type: "toolCall", id: "t1", name: "calendar", arguments: {} },
      ],
    };
    expect(chatMessageForVoice(step)).toBeUndefined();
    expect(chatMessageForVoice({ role: "toolResult", content: [{ type: "text", text: "3 events" }] })).toBeUndefined();
    expect(
      chatMessageForVoice({ role: "user", content: "Call started", playerOneSystem: { type: "voice-call" } }),
    ).toBeUndefined();
    expect(
      chatMessageForVoice({ role: "user", content: "x", __playerOne: { system: { type: "notice" } } }),
    ).toBeUndefined();
    expect(chatMessageForVoice(agent("   "))).toBeUndefined();
    expect(
      chatMessageForVoice({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] }),
    ).toBeUndefined();
  });

  it("gives the operator's own words only: never a local agent's, a peer's, an app's or the system's turns", () => {
    const from = (provenance: Record<string, unknown>) => ({ role: "user", content: "text", provenance });
    expect(chatMessageForVoice(from({ kind: "external_user" }))).toEqual({ role: "user", text: "text" });
    expect(chatMessageForVoice(from({ kind: "inter_session" }))).toBeUndefined();
    expect(chatMessageForVoice(from({ kind: "remote_peer" }))).toBeUndefined();
    expect(chatMessageForVoice(from({ kind: "internal_system" }))).toBeUndefined();
    expect(chatMessageForVoice(from({ kind: "external_user", sourceChannel: "openai-http" }))).toBeUndefined();
    // The legacy key a system entry was once stored under.
    expect(chatMessageForVoice({ role: "user", content: "x", openclawSystem: { type: "notice" } })).toBeUndefined();
  });

  it("gives the last ten messages that were said, oldest first", () => {
    const messages = Array.from({ length: 30 }, (_, n) => (n % 2 === 0 ? user(`question ${n}`) : agent(`answer ${n}`)));
    messages.splice(25, 0, { role: "toolResult", content: [{ type: "text", text: "tool output" }] });

    const context = buildRealtimeVoiceContext({ messages });

    expect(context?.messages).toHaveLength(RECENT_CHAT_MESSAGES);
    expect(context?.messages[0]).toEqual({ role: "user", text: "question 20" });
    expect(context?.messages.at(-1)).toEqual({ role: "assistant", text: "answer 29" });
    expect(context?.messages.map((message) => message.text)).not.toContain("tool output");
  });

  it("caps the whole at about 2,000 tokens, keeping the newest, and clips one long message", () => {
    const long = "y".repeat(RECENT_CHAT_MESSAGE_MAX_CHARS * 3);
    const messages = Array.from({ length: 10 }, (_, n) => user(`${n}:${long}`));

    const context = buildRealtimeVoiceContext({ messages });
    const texts = context?.messages.map((message) => message.text) ?? [];

    expect(texts.every((text) => text.length <= RECENT_CHAT_MESSAGE_MAX_CHARS)).toBe(true);
    expect(texts.join("").length).toBeLessThanOrEqual(RECENT_CHAT_MAX_CHARS);
    // The newest is kept; the oldest give way.
    expect(texts.at(-1)?.startsWith("9:")).toBe(true);
    expect(texts[0]?.startsWith("0:")).toBe(false);
  });

  it("masks secrets in full", () => {
    const key = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"; // secret-scan-ok: test fixture
    const context = buildRealtimeVoiceContext({ messages: [user(`The key is ${key}`)], summary: `Set ${key}` });
    expect(JSON.stringify(context)).not.toContain(key.slice(0, 6));
    expect(context?.messages[0]?.text).toContain("The key is ***");
  });

  it("adds the compaction summary, clipped, and gives nothing for a chat with neither", () => {
    const summary = "s".repeat(RECENT_CHAT_SUMMARY_MAX_CHARS * 2);
    const context = buildRealtimeVoiceContext({ messages: [], summary });
    expect(context?.messages).toEqual([]);
    expect(context?.summary?.length).toBeLessThanOrEqual(RECENT_CHAT_SUMMARY_MAX_CHARS);
    expect(buildRealtimeVoiceContext({ messages: [] })).toBeUndefined();
    expect(
      buildRealtimeVoiceContext({ messages: [{ role: "toolResult", content: "x" }], summary: "  " }),
    ).toBeUndefined();
  });
});
