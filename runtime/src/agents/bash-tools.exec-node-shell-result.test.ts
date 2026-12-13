// Ruling 4 of private-repo/1p/plans/sidekick/sections/05-full-access.md: the result tells the truth
// about what ran and what was dropped. These pin the parts a model would
// otherwise have to guess: an empty stream says it is empty rather than being
// omitted, a cut stream says how much was cut and where the rest is, and a
// restarted shell says the working directory was reset.
//
// The three ways output is lost are pinned separately, because the remedy
// differs and a marker naming the wrong one sends the model down the wrong
// road: the result showed a budget's worth (page it), the registry kept a
// bounded slice (raise the retention), the computer capped the run (the bytes
// do not exist anywhere).

import { describe, expect, it } from "vitest";
import type { NodeShellRunResult } from "./bash-tools.exec-node-shell-contract.js";
import {
  buildNodeShellResultText,
  buildNodeShellStartedText,
  describeShellSession,
  type NodeShellResultLimits,
} from "./bash-tools.exec-node-shell-result.js";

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
    session: { state: "reused", idleTimeoutMs: 1_800_000, cwd: "C:\\Users\\operator" },
    substitutedRefs: [],
    ...overrides,
  };
}

function limits(overrides: Partial<NodeShellResultLimits> = {}): NodeShellResultLimits {
  return {
    shownChars: 20_000,
    retainChars: 5_000_000,
    retainMs: 30 * 60 * 1000,
    wireClampBytes: 5_000_000,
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
      limits: limits(),
    });
    expect(text).toContain("computer: Frank's PC (windows 11)");
    expect(text).toContain("shell: pwsh 7.4.2");
    expect(text).toContain("stdout:\nhello");
    expect(text).toContain("stderr:\n(empty)");
    expect(text).toContain("exit code: 0");
    expect(text).toContain("timed out: no");
    expect(text).toContain("session id for the process tool: ab12cd34");
  });

  it("shows output whole and marks nothing when it fits the budget", () => {
    const text = buildNodeShellResultText({
      result: result({ stdout: "x".repeat(500), totalBytes: { stdout: 500, stderr: 0 } }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 1_000 }),
    });
    expect(text).toContain("x".repeat(500));
    expect(text).not.toContain("output truncated");
  });

  it("shows the head of a long stream and says the process tool pages the rest", () => {
    const text = buildNodeShellResultText({
      result: result({
        stdout: `${"a".repeat(99)}\n${"b".repeat(900)}`,
        totalBytes: { stdout: 1_000, stderr: 0 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 100 }),
    });
    // Head, not tail: `process log offset=...` continues from where this ends.
    expect(text).toContain(`stdout:\n${"a".repeat(99)}`);
    expect(text).not.toContain("b".repeat(10));
    // The offset is NAMED, and named in lines: every other number in this
    // marker is a character count, and a model handed both units and no label
    // paged by characters, landed past the end of the log, and read the empty
    // slice as lost output (macOS lane 4, 2026-09-10). One `\n` was shown, so
    // paging resumes at line 1.
    expect(text).toContain(
      "[output truncated: showing first 100 of 1,000 chars; " +
        "process log sessionId=ab12cd34 offset=1 reads the rest " +
        "(offset and limit count lines, not chars), retained for 30 min]",
    );
  });

  it("resumes at the line the result stopped inside, not after it", () => {
    // Cut mid-line, so that line was shown in part. The offset counts only the
    // lines that ENDED, and paging re-reads the partial one whole rather than
    // resuming inside it and silently dropping the half nobody saw.
    const text = buildNodeShellResultText({
      result: result({ stdout: "one\ntwo\nthree\nfour\n", totalBytes: { stdout: 19, stderr: 0 } }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 10 }),
    });
    expect(text).toContain("stdout:\none\ntwo\nth\n");
    expect(text).toContain("offset=2 reads the rest");
  });

  it("counts the whole of stdout before stderr's offset, since the log holds both", () => {
    // The registry keeps one aggregated string per run with stdout first, so a
    // stderr offset that started at zero would page a line stdout already
    // showed.
    const text = buildNodeShellResultText({
      result: result({
        stdout: "a\nb\nc\n",
        stderr: "e1\ne2\ne3\ne4\n",
        totalBytes: { stdout: 6, stderr: 12 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 12 }),
    });
    const stderrMarker = text.split("stderr:")[1];
    // Three stdout lines, then whatever of stderr was shown.
    expect(stderrMarker).toMatch(/offset=([4-9]|\d{2,}) reads the rest/);
  });

  it("says when the computer capped the run, so the rest was never sent", () => {
    const text = buildNodeShellResultText({
      result: result({
        stdout: "x".repeat(200),
        truncated: { stdout: true, stderr: false },
        totalBytes: { stdout: 812_340, stderr: 0 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 20_000 }),
    });
    expect(text).toContain(
      "[output truncated: showing first 200 of 812,340 chars; " +
        "the computer capped the output at 5 MB, so the rest was never sent]",
    );
    // Everything that arrived is on screen, so there is nothing to page.
    expect(text).not.toContain("process log sessionId=");
  });

  it("names both the paging and the computer's cap when both cut the same stream", () => {
    const text = buildNodeShellResultText({
      result: result({
        stdout: "x".repeat(4_000),
        truncated: { stdout: true, stderr: false },
        totalBytes: { stdout: 9_000_000, stderr: 0 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 1_000 }),
    });
    expect(text).toContain("showing first 1,000 of 9,000,000 chars");
    // One unbroken line of x's, so nothing has ended and paging resumes at 0.
    expect(text).toContain(
      "process log sessionId=ab12cd34 offset=0 reads the rest " +
        "(offset and limit count lines, not chars), retained for 30 min",
    );
    expect(text).toContain("the computer capped the output at 5 MB, so the rest was never sent");
  });

  it("says so when the registry keeps less than arrived", () => {
    const text = buildNodeShellResultText({
      result: result({ stdout: "x".repeat(4_000), totalBytes: { stdout: 4_000, stderr: 0 } }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 100, retainChars: 1_500 }),
    });
    expect(text).toContain("only the first 1,500 chars were retained");
  });

  it("keeps stderr on screen when stdout is far over the budget", () => {
    // A chatty command that failed: the one line that says why is in stderr,
    // and a budget spent entirely on stdout would hide it (ruling 4).
    const text = buildNodeShellResultText({
      result: result({
        stdout: "x".repeat(50_000),
        stderr: "error: the path does not exist\n",
        exitCode: 1,
        totalBytes: { stdout: 50_000, stderr: 31 },
      }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 1_000 }),
    });
    expect(text).toContain("stderr:\nerror: the path does not exist");
    expect(text).toContain("showing first 969 of 50,000 chars");
  });

  it("gives stdout the budget stderr does not use", () => {
    const text = buildNodeShellResultText({
      result: result({ stdout: "x".repeat(5_000), stderr: "", totalBytes: { stdout: 5_000, stderr: 0 } }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits({ shownChars: 1_000 }),
    });
    expect(text).toContain("showing first 1,000 of 5,000 chars");
  });

  it("names the substituted references and counts the scrubbed occurrences", () => {
    const text = buildNodeShellResultText({
      result: result({ stdout: "[REDACTED]\n" }),
      sessionId: "ab12cd34",
      substitutedRefs: ["k1"],
      scrubbedMatches: 2,
      limits: limits(),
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
      limits: limits(),
    });
    expect(text).toContain("exit code: not reported");
    expect(text).toContain("timed out: yes");
  });
});

describe("buildNodeShellStartedText", () => {
  it("says how long the output stays pageable", () => {
    const text = buildNodeShellStartedText({
      sessionId: "ab12cd34",
      computerName: "Frank's PC",
      session: { state: "new", idleTimeoutMs: 1_800_000 },
      substitutedRefs: [],
      retainMs: 30 * 60 * 1000,
    });
    expect(text).toContain("log, poll or kill on sessionId=ab12cd34");
    expect(text).toContain("for 30 min after it finishes");
  });

  // Ruling 4: every result names the computer and the shell. The finished
  // header has always said `shell: pwsh 7.4.2`; the streaming line said only
  // the computer, so a backgrounded run left the model guessing which syntax to
  // write next.
  it("names the shell beside the computer", () => {
    const text = buildNodeShellStartedText({
      sessionId: "tender-gulf",
      computerName: "host.example.com",
      shell: { name: "pwsh", version: "7.4" },
      session: { state: "new", idleTimeoutMs: 1_800_000 },
      substitutedRefs: [],
      retainMs: 30 * 60 * 1000,
    });
    expect(text.startsWith("Started on host.example.com (pwsh 7.4, session tender-gulf).")).toBe(true);
  });

  it("names the shell the same way the finished header does", () => {
    const shell = { name: "pwsh", version: "7.4.2" };
    const started = buildNodeShellStartedText({
      sessionId: "ab12cd34",
      computerName: "Frank's PC",
      shell,
      session: { state: "new" },
      substitutedRefs: [],
      retainMs: 30 * 60 * 1000,
    });
    const finished = buildNodeShellResultText({
      result: result({ shell }),
      sessionId: "ab12cd34",
      substitutedRefs: [],
      scrubbedMatches: 0,
      limits: limits(),
    });
    expect(started).toContain("(pwsh 7.4.2, session ab12cd34)");
    expect(finished).toContain("shell: pwsh 7.4.2");
  });

  it("says the shell is pending rather than inventing one the ack did not carry", () => {
    const text = buildNodeShellStartedText({
      sessionId: "tender-gulf",
      computerName: "host.example.com",
      session: { state: "new" },
      substitutedRefs: [],
      retainMs: 30 * 60 * 1000,
    });
    expect(text.startsWith("Started on host.example.com (shell pending, session tender-gulf).")).toBe(true);
    expect(text).not.toContain("pwsh");
  });

  it("names a shell that reported no version", () => {
    const text = buildNodeShellStartedText({
      sessionId: "tender-gulf",
      computerName: "host.example.com",
      shell: { name: "bash" },
      session: { state: "new" },
      substitutedRefs: [],
      retainMs: 30 * 60 * 1000,
    });
    expect(text).toContain("(bash, session tender-gulf)");
  });
});

describe("describeShellSession", () => {
  it("states the idle timeout on a new session", () => {
    expect(describeShellSession({ state: "new", idleTimeoutMs: 1_800_000 })).toContain("idle timeout 30m");
  });

  it("says a restarted session lost its state", () => {
    const text = describeShellSession({ state: "restarted-idle", idleTimeoutMs: 1_800_000, cwd: "/home/operator" });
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
