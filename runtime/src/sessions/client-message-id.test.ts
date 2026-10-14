import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
  applyClientMessageIdToUserMessage,
  normalizeClientMessageId,
  readClientMessageId,
} from "./client-message-id.js";

describe("client message id metadata", () => {
  it("normalises direct and wire-projected ids", () => {
    expect(normalizeClientMessageId("  send-1  ")).toBe("send-1");
    expect(normalizeClientMessageId("   ")).toBeUndefined();
    expect(readClientMessageId({ clientMessageId: "send-direct" })).toBe("send-direct");
    expect(readClientMessageId({ __playerOne: { clientMessageId: "send-wire" } })).toBe("send-wire");
  });

  it("decorates only the persisted copy of a user message", () => {
    const message = { role: "user", content: "clean user text" } as AgentMessage;

    const persisted = applyClientMessageIdToUserMessage(message, "send-2");

    expect(message).not.toHaveProperty("clientMessageId");
    expect(persisted).toMatchObject({
      role: "user",
      content: "clean user text",
      clientMessageId: "send-2",
    });
    expect(JSON.stringify(persisted)).not.toContain("<!-- clientId:");
  });

  it("does not decorate assistant messages or replace an existing id", () => {
    const assistant = { role: "assistant", content: [] } as unknown as AgentMessage;
    expect(applyClientMessageIdToUserMessage(assistant, "send-3")).toBe(assistant);

    const user = {
      role: "user",
      content: "hello",
      clientMessageId: "send-existing",
    } as unknown as AgentMessage;
    expect(applyClientMessageIdToUserMessage(user, "send-new")).toBe(user);
    expect(readClientMessageId(user)).toBe("send-existing");
  });
});
