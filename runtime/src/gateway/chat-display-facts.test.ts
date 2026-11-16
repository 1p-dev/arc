import { describe, expect, it } from "vitest";
import { chatDisplayFacts } from "./chat-display-facts.js";

// What session_index.get tells the UI about how a chat draws its messages
// between agents, from the chat's own record.

describe("chatDisplayFacts", () => {
  it("names the chat's own mode, and nothing while the chat follows every chat's value", () => {
    expect(chatDisplayFacts("agent:main:aa:one", { teamChatDisplay: "hide" })).toEqual({ teamChatDisplay: "hide" });
    expect(chatDisplayFacts("agent:main:aa:one", {})).toEqual({});
    expect(chatDisplayFacts("agent:main:aa:one", undefined)).toEqual({});
    // A word an older or newer build wrote is not a mode here: the chat follows every chat's value.
    expect(chatDisplayFacts("agent:main:aa:one", { teamChatDisplay: "folded" as never })).toEqual({});
  });

  it("marks a chat a coding harness started with chat_start, whose startedBy is its peer id", () => {
    expect(chatDisplayFacts("agent:main:aa:one", { startedBy: "mcp:ak_laptop" })).toEqual({ harnessChat: true });
  });

  it("marks a harness's own mcp chat with an agent, which the agent opens to message it", () => {
    expect(chatDisplayFacts("agent:main:mcp:default:direct:ak_laptop", undefined)).toEqual({ harnessChat: true });
  });

  it("leaves the operator's own chats unmarked, a chat a harness only posted into among them", () => {
    expect(chatDisplayFacts("agent:main:aa:two", undefined)).toEqual({});
    expect(chatDisplayFacts("agent:main:main", { startedBy: "" })).toEqual({});
    expect(chatDisplayFacts("agent:main:aa:three", { startedBy: "mcp:" })).toEqual({});
  });

  it("carries both at once: a harness chat keeps the mode it was given, which the UI does not apply there", () => {
    expect(chatDisplayFacts("agent:main:aa:one", { startedBy: "mcp:ak_laptop", teamChatDisplay: "compact" })).toEqual({
      teamChatDisplay: "compact",
      harnessChat: true,
    });
  });
});
