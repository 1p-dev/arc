import { afterEach, describe, expect, it } from "vitest";
import { buildChatTraceRecord, isChatTraceEnabled, readChatTraceClientId } from "./chat-trace.js";

describe("chat trace", () => {
  afterEach(() => {
    delete process.env.OPENCLAW_CHAT_TRACE;
  });

  it("is opt-in", () => {
    expect(isChatTraceEnabled()).toBe(false);
    process.env.OPENCLAW_CHAT_TRACE = "1";
    expect(isChatTraceEnabled()).toBe(true);
  });

  it("builds an absolute-time correlation record", () => {
    expect(buildChatTraceRecord("session.message.publish", { messageId: "m1" }, 1234)).toEqual({
      at: "1970-01-01T00:00:01.234Z",
      atMs: 1234,
      stage: "session.message.publish",
      messageId: "m1",
    });
  });

  it("reads client ids from string and block content", () => {
    expect(readChatTraceClientId("hello\n<!-- clientId:send-123 -->")).toBe("send-123");
    expect(
      readChatTraceClientId({
        content: [{ type: "text", text: "hello\n<!-- clientId:send-456 -->" }],
      }),
    ).toBe("send-456");
  });
});
