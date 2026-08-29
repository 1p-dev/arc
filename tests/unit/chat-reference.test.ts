/**
 * The chat reference: a session key rendered so it cannot be used as a route,
 * yet converts back losslessly (plugin-migration chunk 09).
 */
import { describe, expect, it } from "vitest";
import { toChatReference } from "../../easyclaw/src/sessions/chat-reference.js";

describe("toChatReference", () => {
  it("drops the agent prefix and swaps colons for slashes", () => {
    expect(toChatReference("agent:main:aa:0b1e6c2a-1111-2222-3333-444444444444")).toBe(
      "chat:main/aa/0b1e6c2a-1111-2222-3333-444444444444",
    );
  });

  it("appends the entry marker when one is given and ignores a blank one", () => {
    expect(toChatReference("agent:main:aa:abc", "entry-9")).toBe("chat:main/aa/abc@entry-9");
    expect(toChatReference("agent:main:aa:abc", "   ")).toBe("chat:main/aa/abc");
  });

  it("keeps a key without the agent prefix intact apart from the separators", () => {
    expect(toChatReference("telegram:555000123")).toBe("chat:telegram/555000123");
  });

  it("trims the key and falls back to a bare chat for an empty one", () => {
    expect(toChatReference("  agent:bay:cron:job-1  ")).toBe("chat:bay/cron/job-1");
    expect(toChatReference("")).toBe("chat");
    expect(toChatReference("   ")).toBe("chat");
  });

  it("round-trips: the reference body converts back to the canonical key", () => {
    const key = "agent:main:subagent:job-2-run-7";
    const reference = toChatReference(key);
    const body = reference.slice("chat:".length);
    expect(`agent:${body.split("/").join(":")}`).toBe(key);
  });
});
