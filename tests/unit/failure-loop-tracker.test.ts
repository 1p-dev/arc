import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_FOUND_THRESHOLD, REPEATED_FAILURE_THRESHOLD, consumeNotFoundWarning, getInlineLoopStop, matchNotFoundTool, recordToolCallOutcome, resetFailureLoop } from "../../easyclaw/src/agents/tools/policy/failure-loop-tracker.js";

/**
 * Chunk 07 stage two characterisation: the per-session failure-loop tracker
 * (the loop breaker that rides the tool-result channel), pinned before it
 * moves to the gateway. The module arrived with four wording cases; the
 * streak semantics, the two thresholds, the fingerprint rules, the expiry and
 * the cap were unpinned, and every one of them decides whether a looping
 * agent is told to STOP.
 *
 * Session keys carry the `zz-flt-` prefix so no two cases share a streak and
 * nothing collides with a real session on the process-wide store.
 */

const NOT_FOUND = (tool: string) => `Tool ${tool} not found`;

function failNotFound(sessionKey: string, tool: string, notFoundCase?: "unknown" | "not_loaded" | "policy_denied" | "owner_only") {
  recordToolCallOutcome({
    sessionKey,
    toolName: tool,
    isError: true,
    resultText: NOT_FOUND(tool),
    notFoundCase,
  });
}

function failGeneric(sessionKey: string, tool: string, error: string) {
  recordToolCallOutcome({ sessionKey, toolName: tool, isError: true, resultText: error });
}

describe("matchNotFoundTool", () => {
  it("recovers the tool name from both message forms and answers null otherwise", () => {
    expect(matchNotFoundTool("Tool oc_cron not found")).toBe("oc_cron");
    expect(matchNotFoundTool("Tool web_search is not available in this session")).toBe("web_search");
    expect(matchNotFoundTool("Error: Tool ns:tool.v2 not found")).toBe("ns:tool.v2");
    expect(matchNotFoundTool("the file was not found")).toBeNull();
    expect(matchNotFoundTool("")).toBeNull();
  });
});

describe("not-found streaks", () => {
  const key = "zz-flt-not-found";

  beforeEach(() => resetFailureLoop(key));

  it("stays silent below the threshold and fires at it, counting the streak", () => {
    for (let i = 1; i < NOT_FOUND_THRESHOLD; i += 1) {
      failNotFound(key, "process");
      expect(getInlineLoopStop(key)).toBeNull();
    }
    failNotFound(key, "process");
    const stop = getInlineLoopStop(key);
    expect(stop).toContain("STOP");
    expect(stop).toContain("`process`");
    expect(stop).toContain(`failed ${NOT_FOUND_THRESHOLD}x in a row`);
  });

  it("keeps firing on every later iteration, with the current count", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD + 2; i += 1) failNotFound(key, "process");
    expect(getInlineLoopStop(key)).toContain(`failed ${NOT_FOUND_THRESHOLD + 2}x in a row`);
  });

  it("resets to one when a different tool fails", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    expect(getInlineLoopStop(key)).not.toBeNull();
    failNotFound(key, "web_search");
    expect(getInlineLoopStop(key)).toBeNull();
  });

  it("resets when the same tool is re-classified, so a stale verdict never carries", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process", "not_loaded");
    expect(getInlineLoopStop(key)).toContain("not loaded in this session");
    failNotFound(key, "process", "policy_denied");
    expect(getInlineLoopStop(key)).toBeNull();
    failNotFound(key, "process", "policy_denied");
    expect(getInlineLoopStop(key)).toContain("not in your role's tool policy");
  });

  it("forgets the streak on any success", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    recordToolCallOutcome({ sessionKey: key, toolName: "read", isError: false, resultText: "ok" });
    expect(getInlineLoopStop(key)).toBeNull();
    failNotFound(key, "process");
    expect(getInlineLoopStop(key)).toBeNull();
  });

  it("forgets the streak on a user turn (resetFailureLoop)", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    resetFailureLoop(key);
    expect(getInlineLoopStop(key)).toBeNull();
  });

  it("names the tool from the explicit toolName, else from the message, else 'tool'", () => {
    recordToolCallOutcome({ sessionKey: key, toolName: "explicit", isError: true, resultText: NOT_FOUND("regex") });
    recordToolCallOutcome({ sessionKey: key, toolName: "explicit", isError: true, resultText: NOT_FOUND("regex") });
    expect(getInlineLoopStop(key)).toContain("`explicit`");

    resetFailureLoop(key);
    recordToolCallOutcome({ sessionKey: key, isError: true, resultText: NOT_FOUND("from_message") });
    recordToolCallOutcome({ sessionKey: key, isError: true, resultText: NOT_FOUND("from_message") });
    expect(getInlineLoopStop(key)).toContain("`from_message`");

    resetFailureLoop(key);
    for (let i = 0; i < REPEATED_FAILURE_THRESHOLD; i += 1) {
      recordToolCallOutcome({ sessionKey: key, isError: true, resultText: "boom" });
    }
    expect(getInlineLoopStop(key)).toContain("`tool` has failed");
  });

  it("ignores an empty session key entirely", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound("", "process");
    expect(getInlineLoopStop("")).toBeNull();
    expect(consumeNotFoundWarning("")).toBeNull();
  });
});

describe("generic (real tool, same error) streaks", () => {
  const key = "zz-flt-generic";

  beforeEach(() => resetFailureLoop(key));

  it("is more lenient than not-found: fires only at the repeated-failure threshold", () => {
    for (let i = 1; i < REPEATED_FAILURE_THRESHOLD; i += 1) {
      failGeneric(key, "exec", "ECONNRESET");
      expect(getInlineLoopStop(key)).toBeNull();
    }
    failGeneric(key, "exec", "ECONNRESET");
    const stop = getInlineLoopStop(key);
    expect(stop).toContain(`\`exec\` has failed with the same error ${REPEATED_FAILURE_THRESHOLD}x in a row`);
    expect(stop).toContain("Do NOT repeat this call unchanged");
  });

  it("resets when the error text changes (the fingerprint hashes the first 400 chars)", () => {
    for (let i = 0; i < REPEATED_FAILURE_THRESHOLD; i += 1) failGeneric(key, "exec", "ECONNRESET");
    expect(getInlineLoopStop(key)).not.toBeNull();
    failGeneric(key, "exec", "ETIMEDOUT");
    expect(getInlineLoopStop(key)).toBeNull();
  });

  it("treats a switch from a generic failure to a not-found as a new streak", () => {
    for (let i = 0; i < REPEATED_FAILURE_THRESHOLD; i += 1) failGeneric(key, "exec", "ECONNRESET");
    failNotFound(key, "exec");
    expect(getInlineLoopStop(key)).toBeNull();
    failNotFound(key, "exec");
    expect(getInlineLoopStop(key)).toContain("is not available");
  });

  it("never turns a generic streak into the cross-run not-found warning", () => {
    for (let i = 0; i < REPEATED_FAILURE_THRESHOLD; i += 1) failGeneric(key, "exec", "ECONNRESET");
    expect(consumeNotFoundWarning(key)).toBeNull();
  });
});

describe("the inline STOP is case-correct for the terminal cases", () => {
  const key = "zz-flt-cases";

  beforeEach(() => resetFailureLoop(key));

  it("owner_only says the tool is dispatchable only in an owner session and not to re-load it", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "oc_cron", "owner_only");
    const stop = getInlineLoopStop(key);
    expect(stop).toContain("is owner-only");
    expect(stop).toContain("hand it back to the owner");
    expect(stop).not.toContain('load it first with `tools_load');
  });
});

describe("the cross-run system-prompt warning", () => {
  const key = "zz-flt-warning";

  beforeEach(() => resetFailureLoop(key));

  it("is null below the threshold and per-case above it", () => {
    failNotFound(key, "process", "not_loaded");
    expect(consumeNotFoundWarning(key)).toBeNull();
    failNotFound(key, "process", "not_loaded");
    const notLoaded = consumeNotFoundWarning(key);
    expect(notLoaded).toContain(`## ⚠️ Tool "process" not found (${NOT_FOUND_THRESHOLD}x in a row)`);
    expect(notLoaded).toContain('tools_load({ tools: ["process"] })');

    resetFailureLoop(key);
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "nope", "unknown");
    expect(consumeNotFoundWarning(key)).toContain("does not exist");

    resetFailureLoop(key);
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "site_admin", "policy_denied");
    const denied = consumeNotFoundWarning(key);
    expect(denied).toContain("is not in your role's policy");
    expect(denied).toContain("Agents > Advanced > Tools");

    resetFailureLoop(key);
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "oc_cron", "owner_only");
    const ownerOnly = consumeNotFoundWarning(key);
    expect(ownerOnly).toContain("is owner-only");
    expect(ownerOnly).toContain("hand it back to the owner");
  });

  it("does not consume: it keeps answering while the streak stands", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    expect(consumeNotFoundWarning(key)).not.toBeNull();
    expect(consumeNotFoundWarning(key)).not.toBeNull();
  });
});

describe("expiry and the session cap", () => {
  const key = "zz-flt-expiry";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T12:00:00Z"));
    resetFailureLoop(key);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops a streak the agent has moved on from after five minutes, on both readers", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    vi.setSystemTime(new Date("2026-08-29T12:04:59Z"));
    expect(getInlineLoopStop(key)).not.toBeNull();
    vi.setSystemTime(new Date("2026-08-29T12:05:01Z"));
    expect(getInlineLoopStop(key)).toBeNull();

    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    vi.setSystemTime(new Date("2026-08-29T12:10:02Z"));
    expect(consumeNotFoundWarning(key)).toBeNull();
  });

  it("evicts the oldest session once more than a thousand are tracked", () => {
    for (let i = 0; i < NOT_FOUND_THRESHOLD; i += 1) failNotFound(key, "process");
    expect(getInlineLoopStop(key)).not.toBeNull();
    for (let i = 0; i < 1000; i += 1) failGeneric(`zz-flt-cap-${i}`, "exec", "boom");
    expect(getInlineLoopStop(key)).toBeNull();
    for (let i = 0; i < 1000; i += 1) resetFailureLoop(`zz-flt-cap-${i}`);
  });

  it("re-inserts a continuing streak at the tail, so the busiest session is the last evicted", () => {
    const survivor = "zz-flt-survivor";
    resetFailureLoop(survivor);
    failNotFound(survivor, "process");
    for (let i = 0; i < 999; i += 1) failGeneric(`zz-flt-cap-${i}`, "exec", "boom");
    // The survivor's second failure touches recency: it is no longer the oldest.
    failNotFound(survivor, "process");
    failGeneric("zz-flt-cap-extra-1", "exec", "boom");
    failGeneric("zz-flt-cap-extra-2", "exec", "boom");
    expect(getInlineLoopStop(survivor)).not.toBeNull();
    resetFailureLoop(survivor);
    for (let i = 0; i < 999; i += 1) resetFailureLoop(`zz-flt-cap-${i}`);
    resetFailureLoop("zz-flt-cap-extra-1");
    resetFailureLoop("zz-flt-cap-extra-2");
  });
});
