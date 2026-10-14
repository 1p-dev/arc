import { describe, expect, it } from "vitest";
import { sidekickChatToken } from "./sidekick-chat-token.js";

describe("sidekickChatToken", () => {
  it("is the same for the same chat and different for another", () => {
    const one = sidekickChatToken("agent:main:chat:one");
    expect(one).toBe(sidekickChatToken(" agent:main:chat:one "));
    expect(one).not.toBe(sidekickChatToken("agent:main:chat:two"));
  });

  it("is sixteen hex characters, which is what the extension keeps, and says nothing of the key", () => {
    const token = sidekickChatToken("agent:main:project-x:9f3c");
    expect(token).toMatch(/^[0-9a-f]{16}$/);
    expect(token).not.toContain("main");
  });

  it("is nothing for a call with no chat behind it, so the browser keeps its one-slot rule", () => {
    expect(sidekickChatToken(undefined)).toBeUndefined();
    expect(sidekickChatToken("  ")).toBeUndefined();
  });
});
