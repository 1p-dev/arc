import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { applyReplyToMessageFlag, readReplyToMessageFlag } from "./reply-to-message.js";

describe("reply-to message metadata", () => {
  it("reads stored and wire-projected flags", () => {
    expect(readReplyToMessageFlag({ replyToMessage: true })).toBe(true);
    expect(readReplyToMessageFlag({ __playerOne: { replyToMessage: true } })).toBe(true);
    expect(readReplyToMessageFlag({ replyToMessage: false })).toBe(false);
  });

  it("decorates only the persisted copy of a user message", () => {
    const message = { role: "user", content: "clean user text" } as AgentMessage;

    const persisted = applyReplyToMessageFlag(message, true);

    expect(message).not.toHaveProperty("replyToMessage");
    expect(persisted).toMatchObject({
      role: "user",
      content: "clean user text",
      replyToMessage: true,
    });
  });

  it("does not decorate ordinary user turns or assistant messages", () => {
    const user = { role: "user", content: "hello" } as AgentMessage;
    const assistant = { role: "assistant", content: [] } as unknown as AgentMessage;

    expect(applyReplyToMessageFlag(user, false)).toBe(user);
    expect(applyReplyToMessageFlag(assistant, true)).toBe(assistant);
  });
});
