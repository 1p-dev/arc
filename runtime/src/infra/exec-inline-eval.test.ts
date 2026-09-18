import { describe, expect, it } from "vitest";
import {
  allowAlwaysPersistsFor,
  describeInterpreterInlineEval,
  detectInterpreterInlineEvalArgv,
  isInterpreterLikeAllowlistPattern,
  splitAllowAlwaysPatterns,
} from "./exec-inline-eval.js";

describe("exec inline eval detection", () => {
  it("detects common interpreter eval flags", () => {
    const cases = [
      { argv: ["python3", "-c", "print('hi')"], expected: "python3 -c" },
      { argv: ["/usr/bin/node", "--eval", "console.log('hi')"], expected: "node --eval" },
      { argv: ["perl", "-E", "say 1"], expected: "perl -e" },
      { argv: ["osascript", "-e", "beep"], expected: "osascript -e" },
    ];
    for (const testCase of cases) {
      const hit = detectInterpreterInlineEvalArgv(testCase.argv);
      expect(hit).not.toBeNull();
      expect(describeInterpreterInlineEval(hit!)).toBe(testCase.expected);
    }
  });

  it("ignores normal script execution", () => {
    expect(detectInterpreterInlineEvalArgv(["python3", "script.py"])).toBeNull();
    expect(detectInterpreterInlineEvalArgv(["node", "script.js"])).toBeNull();
  });

  it("matches interpreter-like allowlist patterns", () => {
    expect(isInterpreterLikeAllowlistPattern("/usr/bin/python3")).toBe(true);
    expect(isInterpreterLikeAllowlistPattern("**/node")).toBe(true);
    expect(isInterpreterLikeAllowlistPattern("/usr/bin/rg")).toBe(false);
  });
});

/**
 * The defect the 0.3.254 tenant shakedown found (abnormality 1): an "Always
 * allow" on `python3 -c 'print(1)'` wrote `/usr/bin/python3` to the agent's
 * allowlist, and the allowlist matches on the program alone, so every later
 * `python3 -c '<anything>'` ran with no card. One harmless-looking answer had
 * granted arbitrary execution -- the state `security audit` already reports as
 * a finding (collectInterpreterAllowlistHits).
 *
 * The strictInlineEval guard beside it never fired, because that mode is off by
 * default; these rules do not depend on it.
 */
describe("what an always-allow answer may keep", () => {
  it("keeps ordinary programs and drops the interpreters", () => {
    const split = splitAllowAlwaysPatterns(["/usr/bin/ssh", "/usr/bin/python3", "/usr/bin/rg", "**/node"]);
    expect(split.persist).toEqual(["/usr/bin/ssh", "/usr/bin/rg"]);
    expect(split.interpreters).toEqual(["/usr/bin/python3", "**/node"]);
  });

  it("ignores blanks rather than writing an empty pattern", () => {
    expect(splitAllowAlwaysPatterns([undefined, null, "", "  ", "/usr/bin/ssh"]).persist).toEqual(["/usr/bin/ssh"]);
  });

  it("tells the card the same thing it tells the writer", () => {
    // The operator's own case: one answer on ssh covers every later ssh.
    expect(allowAlwaysPersistsFor({ security: "allowlist", resolvedPath: "/usr/bin/ssh" })).toBe(true);
    // The defect above: offered nowhere, written nowhere.
    expect(allowAlwaysPersistsFor({ security: "allowlist", resolvedPath: "/usr/bin/python3" })).toBe(false);
    // Under any other policy there is nothing durable to write.
    expect(allowAlwaysPersistsFor({ security: "full", resolvedPath: "/usr/bin/ssh" })).toBe(false);
    // An older runtime says neither, and the gateway stays the authority.
    expect(allowAlwaysPersistsFor({})).toBe(true);
  });
});
