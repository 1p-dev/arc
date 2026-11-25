/**
 * The cache-break line (A-1125-69): one `evt=cache-break` warning for the call
 * that lost the cache, with the session, the model, the numbers and the
 * trigger, and never any message content.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  CACHE_BREAK_MAX_SESSIONS,
  noteCacheBreakInput,
  observeModelCallUsage,
} from "./cache-break-monitor.js";

const SESSION = "agent:coder:main";
const T0 = 1_800_000_000_000;
let lines: string[];

function assistant(usage: { input: number; cacheRead: number; cacheWrite: number }, startedAt: number) {
  return {
    role: "assistant",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: "private reply" }],
    usage: { ...usage, output: 10 },
    timestamp: startedAt,
  };
}

beforeEach(() => {
  __testing.reset();
  lines = [];
  __testing.setLoggerForTest({ warn: (message: string) => lines.push(message) });
});

afterEach(() => {
  __testing.reset();
});

describe("the cache-break warning", () => {
  it("logs one line for the call that lost the cache, naming what started it", () => {
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 500, cacheRead: 50_000, cacheWrite: 1_500 }, T0),
      now: () => T0 + 10_000,
    });
    noteCacheBreakInput(SESSION, { role: "toolResult", toolName: "read", content: "private tool output" });
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 400, cacheRead: 2_000, cacheWrite: 51_000 }, T0 + 25_000),
      now: () => T0 + 40_000,
    });

    expect(lines).toEqual([
      "evt=cache-break session=agent:coder:main model=anthropic/claude-opus-5-5 prevPromptTokens=52000" +
        " cacheRead=2000 cacheWrite=51000 sinceS=15 trigger=toolResult:read",
    ]);
    expect(lines.join("\n")).not.toContain("private");
  });

  it("is silent while the cache holds, and on a session's first call", () => {
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 500, cacheRead: 0, cacheWrite: 50_000 }, T0),
      now: () => T0 + 10_000,
    });
    noteCacheBreakInput(SESSION, { role: "user", content: "next" });
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 300, cacheRead: 50_000, cacheWrite: 400 }, T0 + 20_000),
      now: () => T0 + 30_000,
    });

    expect(lines).toEqual([]);
  });

  it("keeps the previous call through a failed call with no usage", () => {
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 500, cacheRead: 50_000, cacheWrite: 1_500 }, T0),
      now: () => T0 + 10_000,
    });
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 0, cacheRead: 0, cacheWrite: 0 }, T0 + 12_000),
      now: () => T0 + 13_000,
    });
    noteCacheBreakInput(SESSION, { role: "user", content: "retry" });
    observeModelCallUsage({
      sessionKey: SESSION,
      message: assistant({ input: 50_000, cacheRead: 0, cacheWrite: 0 }, T0 + 20_000),
      now: () => T0 + 30_000,
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("trigger=user");
  });

  it("remembers a bounded number of sessions", () => {
    for (let i = 0; i < CACHE_BREAK_MAX_SESSIONS + 20; i += 1) {
      observeModelCallUsage({
        sessionKey: `agent:coder:s${i}`,
        message: assistant({ input: 100, cacheRead: 5_000, cacheWrite: 0 }, T0),
        now: () => T0 + 1_000,
      });
    }
    expect(__testing.sessionCount()).toBe(CACHE_BREAK_MAX_SESSIONS);
  });
});
