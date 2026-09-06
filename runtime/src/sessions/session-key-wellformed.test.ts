import { describe, expect, it } from "vitest";
import { isWellFormedSessionKey, normalizeSessionKey } from "./session-key-utils.js";

/**
 * 0.3.197 shakedown, N7. `{"key":"agent:general:dashboard:"}` -- the uuid
 * missing -- was accepted by `sessions.patch` with `ok:true` and CREATED an
 * entry, and `session_index.pin` on the same string took the pinned count from
 * 23 to 24. A key with no id addressed a row, and made one.
 *
 * Same family as the 0.3.196 mixed-case defect `normalizeSessionKey` closed:
 * one malformed address, one extra row nobody asked for.
 */
describe("isWellFormedSessionKey", () => {
  it("refuses the shakedown's key: the shape is right and the id is gone", () => {
    expect(isWellFormedSessionKey("agent:general:dashboard:")).toBe(false);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["empty", ""],
    ["whitespace only", "   "],
    ["a whitespace id", "agent:general:dashboard:   "],
    ["a leading colon", ":general:dashboard:abc"],
    ["an empty agent id", "agent::dashboard:abc"],
    ["an empty middle segment", "agent:general::abc"],
    ["a doubled colon at the end", "agent:general:dashboard::"],
  ])("refuses %s", (_label, value) => {
    expect(isWellFormedSessionKey(value)).toBe(false);
  });

  it.each([
    ["a dashboard chat", "agent:general:dashboard:07cdf482-1874-414d-b894-9d999809077f"],
    ["a subagent chat", "agent:general:subagent:a2a-bb3c6085-7c9c-4c65-af64-554458b33cb2"],
    ["the three-segment main key", "agent:main:main"],
    ["a legacy channel key", "discord:acct-1:guild-2:channel-3"],
    ["a mixed-case key, which folds", "agent:general:dashboard:07CDF482-1874-414D-B894-9D999809077F"],
    ["surrounding whitespace, which trims", "  agent:main:main  "],
  ])("accepts %s", (_label, value) => {
    expect(isWellFormedSessionKey(value)).toBe(true);
  });

  it("is a shape check, not an existence check", () => {
    // Nothing here reads a store: a well-formed key for a session that has
    // never existed is still well formed.
    expect(isWellFormedSessionKey("agent:nobody:dashboard:00000000-0000-0000-0000-000000000000")).toBe(true);
  });

  it("agrees with the canonical fold on what it accepts", () => {
    const key = "  Agent:General:Dashboard:ABC  ";
    expect(isWellFormedSessionKey(key)).toBe(true);
    expect(isWellFormedSessionKey(normalizeSessionKey(key))).toBe(true);
    expect(normalizeSessionKey(key)).toBe("agent:general:dashboard:abc");
  });
});
