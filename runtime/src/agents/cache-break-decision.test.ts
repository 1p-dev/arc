/**
 * When a call counts as a prompt-cache break (A-1125-69): the same session's
 * previous call on the same model, within Anthropic's five-minute cache life,
 * read back less than half.
 */
import { describe, expect, it } from "vitest";
import {
  assessCacheBreak,
  CACHE_BREAK_WINDOW_MS,
  describeCallTrigger,
  type ModelCallUsage,
} from "./cache-break-decision.js";

const T0 = 1_800_000_000_000;

const previous: ModelCallUsage = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  promptTokens: 60_000,
  cacheRead: 58_000,
  cacheWrite: 1_000,
  startedAt: T0 - 20_000,
  endedAt: T0,
};

function call(overrides: Partial<ModelCallUsage>): ModelCallUsage {
  return { ...previous, startedAt: T0 + 30_000, endedAt: T0 + 40_000, ...overrides };
}

describe("a cache break", () => {
  it("is a call that read back less than half of the previous prompt", () => {
    expect(
      assessCacheBreak({ previous, current: call({ cacheRead: 3_000, cacheWrite: 58_000 }), anthropic: true }),
    ).toEqual({
      kind: "break",
      previousPromptTokens: 60_000,
      cacheRead: 3_000,
      cacheWrite: 58_000,
      secondsSincePrevious: 30,
    });
  });

  it("is not a call that read back half or more", () => {
    expect(assessCacheBreak({ previous, current: call({ cacheRead: 30_000 }), anthropic: true })).toEqual({
      kind: "none",
    });
    expect(assessCacheBreak({ previous, current: call({ cacheRead: 61_000 }), anthropic: true }).kind).toBe("none");
  });

  it("is never the session's first call", () => {
    expect(assessCacheBreak({ previous: undefined, current: call({ cacheRead: 0 }), anthropic: true }).kind).toBe(
      "none",
    );
  });

  it("still warns for the drop a compaction causes, which the trigger then explains", () => {
    // A compaction rewrote the history: the next call reads only tools and system.
    const afterCompaction = call({ promptTokens: 20_000, cacheRead: 12_000, cacheWrite: 7_000 });
    expect(assessCacheBreak({ previous, current: afterCompaction, anthropic: true }).kind).toBe("break");
  });

  it("is not a call after the cache's five minutes ran out", () => {
    const late = call({ startedAt: T0 + CACHE_BREAK_WINDOW_MS + 1, cacheRead: 0 });
    expect(assessCacheBreak({ previous, current: late, anthropic: true }).kind).toBe("none");
    const justInTime = call({ startedAt: T0 + CACHE_BREAK_WINDOW_MS, cacheRead: 0 });
    expect(assessCacheBreak({ previous, current: justInTime, anthropic: true }).kind).toBe("break");
  });

  it("is not a call on another model or provider, whose cache is its own", () => {
    expect(
      assessCacheBreak({ previous, current: call({ model: "claude-sonnet-5-5", cacheRead: 0 }), anthropic: true })
        .kind,
    ).toBe("none");
    expect(
      assessCacheBreak({ previous, current: call({ provider: "anthropic-alt", cacheRead: 0 }), anthropic: true }).kind,
    ).toBe("none");
  });

  it("is not judged for a provider other than Anthropic", () => {
    expect(assessCacheBreak({ previous, current: call({ cacheRead: 0 }), anthropic: false }).kind).toBe("none");
  });

  it("is not judged after a prompt too short to have been cached", () => {
    const short = { ...previous, promptTokens: 900, cacheRead: 0 };
    expect(assessCacheBreak({ previous: short, current: call({ cacheRead: 0 }), anthropic: true }).kind).toBe("none");
  });

  it("counts an overlapping call as no gap", () => {
    const overlapping = call({ startedAt: T0 - 5_000, cacheRead: 0 });
    const decision = assessCacheBreak({ previous, current: overlapping, anthropic: true });
    expect(decision.kind === "break" && decision.secondsSincePrevious).toBe(0);
  });
});

describe("the trigger of a call", () => {
  it("names a system entry by its type", () => {
    const entry = {
      role: "user",
      content: "[system] route through teammate",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "team-chat-guidance", severity: "info", forwardToModel: true },
    };
    expect(describeCallTrigger(entry)).toBe("system:team-chat-guidance");
  });

  it("names a tool result by its tool, and a person's message as user, with none of the content", () => {
    expect(describeCallTrigger({ role: "toolResult", toolName: "read", content: [{ type: "text", text: "x" }] })).toBe(
      "toolResult:read",
    );
    expect(describeCallTrigger({ role: "user", content: "secret words" })).toBe("user");
    expect(describeCallTrigger({ role: "custom", customType: "player-one.mid_turn_message", content: "y" })).toBe(
      "custom:player-one.mid_turn_message",
    );
  });

  it("is nothing for an assistant message or no message", () => {
    expect(describeCallTrigger({ role: "assistant", content: [] })).toBeUndefined();
    expect(describeCallTrigger(undefined)).toBeUndefined();
  });
});
