// Tests for the prompt-source classifier.
//
// It is one function over a session key, and the prompt builder branches on its
// answer, so every bucket here is a different prompt. The ordering of the checks
// is part of the contract: a key can carry more than one marker, and the first
// match wins.

import { describe, expect, it } from "vitest";
import { detectPromptSource } from "../../plugin/src/prompt-source.js";

describe("detectPromptSource", () => {
  it("reads the UI route marker as webchat", () => {
    expect(detectPromptSource("agent:main:aa:8f0c7d1e")).toBe("webchat");
  });

  it("reads a live call as voice", () => {
    expect(detectPromptSource("agent:main:voice:8f0c7d1e")).toBe("voice");
  });

  it("reads a job session as subagent", () => {
    expect(detectPromptSource("agent:coordinator:subagent:job-4f2a")).toBe("subagent");
  });

  it("treats anything else with content as a channel", () => {
    for (const key of [
      "agent:main:telegram:12345",
      "agent:main:email:thread-1",
      "agent:main:main",
      "flow-healing:run-1",
      "not-even-a-session-key",
    ]) {
      expect(detectPromptSource(key)).toBe("channel");
    }
  });

  it("reports an absent key as unknown rather than guessing", () => {
    expect(detectPromptSource("")).toBe("unknown");
  });

  it("matches the markers anywhere in the key, not only in the third slot", () => {
    // The check is a substring test, which is what makes it survive the
    // deeper key shapes (subagents of subagents, thread suffixes).
    expect(detectPromptSource("agent:main:subagent:job-1:aa:nested")).toBe("webchat");
    expect(detectPromptSource("agent:main:telegram:group:voice:x")).toBe("voice");
  });

  it("resolves an ambiguous key by the documented order", () => {
    // webchat beats voice beats subagent. Pinned because the order is the only
    // thing separating these three when a key carries two markers, and a
    // reordering would silently change which prompt a session gets.
    expect(detectPromptSource("agent:main:aa:x:voice:y:subagent:z")).toBe("webchat");
    expect(detectPromptSource("agent:main:voice:y:subagent:z")).toBe("voice");
  });

  it("needs the colon delimiters, so a channel merely named after one is not confused", () => {
    expect(detectPromptSource("agent:main:aardvark:1")).toBe("channel");
    expect(detectPromptSource("agent:main:voicemail:1")).toBe("channel");
    expect(detectPromptSource("agent:main:subagents:1")).toBe("channel");
  });
});
