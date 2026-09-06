// Ruling 4 of planning/easy-rider/FULL-ACCESS.md: the result tells the truth
// about what ran and what was dropped. These pin the parts a model would
// otherwise have to guess: an empty stream says it is empty rather than being
// omitted, a cut stream says how much was cut, and a restarted shell says the
// working directory was reset.

import { describe, expect, it } from "vitest";
import type { NodeShellRunResult } from "./bash-tools.exec-node-shell-contract.js";
import { buildNodeShellResultText, describeShellSession } from "./bash-tools.exec-node-shell-result.js";

function result(overrides: Partial<NodeShellRunResult> = {}): NodeShellRunResult {
  return {
    ok: true,
    exitCode: 0,
    timedOut: false,
    stdout: "hello\n",
    stderr: "",
    truncated: { stdout: false, stderr: false },
    totalBytes: { stdout: 6, stderr: 0 },
    computer: { name: "Frank's PC", platform: "windows", osVersion: "11" },
    shell: { name: "pwsh", version: "7.4.2" },
    session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "<home>" },
    substitutedRefs: [],
    ...overrides,
  };
}

describe("buildNodeShellResultText", () => {
  it("labels both streams and states an empty one", () => {
    const text = buildNodeShellResultText({
      result: result(),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
    });
    expect(text).toContain("computer: Frank's PC (windows 11)");
    expect(text).toContain("shell: pwsh 7.4.2");
    expect(text).toContain("stdout:\nhello");
    expect(text).toContain("stderr:\n(empty)");
    expect(text).toContain("exit code: 0");
    expect(text).toContain("timed out: no");
    expect(text).toContain("session id for the process tool: ab12cd34");
  });

  it("marks a truncated stream with the byte counts and how to read the rest", () => {
    const text = buildNodeShellResultText({
      result: result({
        stdout: "x".repeat(100),
        truncated: { stdout: true, stderr: false },
        totalBytes: { stdout: 812_340, stderr: 0 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
    });
    expect(text).toContain(
      "[output truncated: showing first 100 of 812340 bytes; re-run with a higher maxOutput or background it to page with the process tool]",
    );
    // A `run` was cut on the computer, so the process log never held the rest.
    expect(text).not.toContain("offset/limit");
  });

  it("names the substituted references and counts the scrubbed occurrences", () => {
    const text = buildNodeShellResultText({
      result: result({ stdout: "[REDACTED]\n" }),
      sessionId: "ab12cd34",
      substitutedRefs: ["k1"],
      scrubbedMatches: 2,
    });
    expect(text).toContain("vault: substituted vault:{k1}; 2 value occurrences scrubbed from the output");
    expect(text).not.toContain("k1=");
  });

  it("reports a timeout and a missing exit code without inventing one", () => {
    const text = buildNodeShellResultText({
      result: result({ exitCode: null, timedOut: true }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
    });
    expect(text).toContain("exit code: not reported");
    expect(text).toContain("timed out: yes");
  });
});

describe("describeShellSession", () => {
  it("states the idle timeout on a new session", () => {
    expect(describeShellSession({ state: "new", idleTimeoutMs: 1_800_000 })).toContain("idle timeout 30m");
  });

  it("says a restarted session lost its state", () => {
    const text = describeShellSession({ state: "restarted-idle", idleTimeoutMs: 1_800_000, cwd: "<home>" });
    expect(text).toContain("restarted after the idle timeout");
    expect(text).toContain("working directory and shell state were reset");
  });

  it("says a zero idle timeout never closes", () => {
    expect(describeShellSession({ state: "new", idleTimeoutMs: 0 })).toContain("no idle timeout");
  });

  it("does not invent a state the computer did not report", () => {
    expect(describeShellSession({})).toBe("not reported");
  });
});
