import { describe, expect, it } from "vitest";

import {
  clearFailures,
  consumeSuccessHint,
  detectToolFailure,
  isDirectSkillSave,
  recordToolFailure,
} from "../../runtime/src/agents/memory/turn-failures.js";

describe("detectToolFailure — structured details envelope", () => {
  it("treats a RETURNED {status:'error'} (isError false) as a failure", () => {
    // The bug: a failed oc_message send returns isError=false with the payload in
    // details; the content body is a JSON blob the text-scan can't read. Before
    // the envelope fix this returned null (== success) and mis-fired the
    // success-after-failure hint.
    const failure = detectToolFailure({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: "error", error: "send failed" }) }],
      details: { status: "error", error: "send failed" },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(false);
  });

  it("reads errorContext.kind and marks 'missing' exploratory (loop tracker owns it)", () => {
    const failure = detectToolFailure({
      isError: false,
      details: { status: "error", error: "no such tool", errorContext: { kind: "missing" } },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(true);
  });

  it("a non-'missing' kind is a non-exploratory failure (gets the save-the-lesson hint)", () => {
    const failure = detectToolFailure({
      isError: false,
      details: { status: "error", errorContext: { kind: "config" }, error: "not configured" },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(false);
  });

  it("treats a structured transient failure as non-learnable", () => {
    const failure = detectToolFailure({
      isError: false,
      details: {
        status: "error",
        errorContext: { kind: "transient", retriable: true },
        error: "socket hang up",
      },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(true);
  });

  it("prefers the structured code over the human error message for media validation", () => {
    const failure = detectToolFailure({
      isError: false,
      details: {
        status: "error",
        code: "local_media_path_not_allowed",
        error: "Local image path is outside the authorised media roots.",
        errorContext: { kind: "unsupported" },
      },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(true);
  });

  it("reads the envelope from a nested result.details too", () => {
    const failure = detectToolFailure({
      isError: false,
      result: { output: "...", details: { status: "error", error: "boom" } },
    });
    expect(failure).not.toBeNull();
  });

  it("ignores a non-failure status (success is not a failure)", () => {
    expect(detectToolFailure({ isError: false, details: { status: "ok" } })).toBeNull();
    expect(
      detectToolFailure({ isError: false, details: { status: "approval-pending" } }),
    ).toBeNull();
  });

  it("ignores an unknown/invalid errorContext kind on an ok result", () => {
    expect(
      detectToolFailure({ isError: false, details: { status: "ok", errorContext: { kind: "bogus" } } }),
    ).toBeNull();
  });

  it("a bare {status:'failed'} with no errorContext falls through (matches runtime: only error/timeout)", () => {
    // exec timeout / process-inspection results are status:"failed" with no
    // errorContext and benign bodies — they must NOT arm the save-the-lesson
    // ceremony via the envelope. (They fall through to the text scan, which a
    // benign body does not match.)
    expect(
      detectToolFailure({
        isError: false,
        details: { status: "failed" },
        content: [{ type: "text", text: "Command timed out after 30 seconds" }],
      }),
    ).toBeNull();
    expect(
      detectToolFailure({ isError: false, details: { status: "failed", error: "No active session found" } }),
    ).toBeNull();
  });

  it("a {status:'failed'} that DOES carry an errorContext.kind is still a failure", () => {
    const failure = detectToolFailure({
      isError: false,
      details: { status: "failed", errorContext: { kind: "config" }, error: "not configured" },
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(false);
  });

  it("status 'timeout' is still a failure", () => {
    expect(detectToolFailure({ isError: false, details: { status: "timeout" } })).not.toBeNull();
  });
});

describe("detectToolFailure — envelope-absent fallback is unchanged", () => {
  it("still flags a thrown not-found (isError true) as exploratory", () => {
    const failure = detectToolFailure({ isError: true, result: "Tool process not found" });
    expect(failure?.exploratory).toBe(true);
  });

  it("still flags a shell-style text error as a non-exploratory failure", () => {
    const failure = detectToolFailure({ content: [{ type: "text", text: "error: boom" }] });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(false);
  });

  it("still returns null for a plain successful text result", () => {
    expect(detectToolFailure({ content: [{ type: "text", text: "done, 3 rows updated" }] })).toBeNull();
  });

  it("does not classify documentation returned by skills_load as shell failure output", () => {
    expect(
      detectToolFailure({
        toolName: "skills_load",
        isError: false,
        details: "# Skill: windows-help\n\nTroubleshooting: Permission denied means SSH is reachable.",
        content: [{
          type: "text",
          text: "# Skill: windows-help\n\nTroubleshooting: Permission denied means SSH is reachable.",
        }],
      }),
    ).toBeNull();
  });

  it("still classifies the same shell marker when exec returns it", () => {
    expect(
      detectToolFailure({
        toolName: "exec",
        content: [{ type: "text", text: "Permission denied\n\n(Command exited with code 1)" }],
      }),
    ).toEqual({
      summary: "Permission denied (Command exited with code 1)",
      exploratory: false,
    });
  });

  it("does not classify a completed exit-0 exec result as failed from words in its output", () => {
    for (const sample of [
      "grep match: 42: Permission denied\n",
      "docs line: command not found\n",
      "error: old log entry from yesterday\n",
      "HTTP/1.1 500 Internal Server Error\n",
      "unexpected EOF while reading fixture\n",
      "connection refused in example output\n",
    ]) {
      expect(
        detectToolFailure({
          toolName: "exec",
          isError: false,
          details: { status: "completed", exitCode: 0, aggregated: sample },
          content: [{ type: "text", text: sample }],
        }),
        sample,
      ).toBeNull();
    }

    // Same for oc_exec and a nested result.details envelope.
    expect(
      detectToolFailure({
        toolName: "oc_exec",
        isError: false,
        result: {
          content: [{ type: "text", text: "Permission denied" }],
          details: { status: "completed", exitCode: 0 },
        },
        details: { status: "completed", exitCode: 0 },
      }),
    ).toBeNull();

    // Control: non-zero exit, failed status, or isError=true still registers as a failure.
    expect(
      detectToolFailure({
        toolName: "exec",
        isError: false,
        details: { status: "completed", exitCode: 1, aggregated: "Permission denied\n\n(Command exited with code 1)" },
        content: [{ type: "text", text: "Permission denied\n\n(Command exited with code 1)" }],
      }),
    ).toEqual({
      summary: "Permission denied (Command exited with code 1)",
      exploratory: false,
    });
    expect(
      detectToolFailure({
        toolName: "exec",
        isError: true,
        details: { status: "completed", exitCode: 0 },
        content: [{ type: "text", text: "Permission denied" }],
      })?.exploratory,
    ).toBe(false);
    expect(
      detectToolFailure({
        toolName: "exec",
        isError: false,
        details: { status: "failed", exitCode: 0 },
        content: [{ type: "text", text: "Permission denied" }],
      })?.exploratory,
    ).toBe(false);
  });

  it("treats an ordinary SSH connection timeout as non-learnable", () => {
    expect(
      detectToolFailure({
        toolName: "exec",
        isError: false,
        details: { status: "completed", exitCode: 255 },
        content: [{
          type: "text",
          text: "Connection timed out during banner exchange\nConnection to host port 22 timed out\n\n(Command exited with code 255)",
        }],
      }),
    ).toEqual({
      summary: "Connection timed out during banner exchange Connection to host port 22 timed out (Command exited with code 255)",
      exploratory: true,
    });
  });

  it("suppresses lesson prompts for a thrown structured Workspace media denial", () => {
    const failure = detectToolFailure({
      isError: true,
      result: JSON.stringify({
        status: "error",
        code: "workspace_media_access_denied",
        error: "Workspace media could not be authorised for this chat.",
      }),
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(true);
  });

  it("keeps a staging failure learnable because it may indicate an infrastructure fault", () => {
    const failure = detectToolFailure({
      isError: true,
      result: JSON.stringify({
        status: "error",
        code: "workspace_media_stage_failed",
        error: "Workspace media could not be staged for analysis.",
      }),
    });
    expect(failure).not.toBeNull();
    expect(failure?.exploratory).toBe(false);
  });
});

describe("success-after-failure hint gating (the mis-fire)", () => {
  it("a returned {status:'error'} is a failure, so the success hint never arms on it", () => {
    const sessionKey = "test:mis-fire";
    clearFailures(sessionKey);
    // an earlier failure is on record (agent has been retrying)
    recordToolFailure(sessionKey, "oc_message", "send failed");
    // the NEXT call is ALSO a failure (returned status:error). The hook only
    // calls consumeSuccessHint when detectToolFailure returns null — which it no
    // longer does for this shape, so the hint is preserved for a real success.
    const failure = detectToolFailure({
      isError: false,
      details: { status: "error", error: "send failed again" },
    });
    expect(failure).not.toBeNull();
    // a genuine later success still gets exactly one hint
    expect(consumeSuccessHint(sessionKey)).toBe(true);
    expect(consumeSuccessHint(sessionKey)).toBe(false);
    clearFailures(sessionKey);
  });
});

describe("direct skill-save recognition", () => {
  it("recognises an existing SKILL.md edit and a project skill update", () => {
    expect(isDirectSkillSave("edit", { path: "/workspace/skills/example/SKILL.md" })).toBe(true);
    expect(isDirectSkillSave("edit", { file_path: String.raw`C:\\agent\\skills\\example\\skill.md` })).toBe(true);
    expect(isDirectSkillSave("project_skills_admin", { action: "update", skill: "example" })).toBe(true);
  });

  it("does not treat unrelated edits or project-skill lifecycle actions as a saved correction", () => {
    expect(isDirectSkillSave("edit", { path: "/workspace/README.md" })).toBe(false);
    expect(isDirectSkillSave("write", { path: "/workspace/skills/example/SKILL.md" })).toBe(false);
    expect(isDirectSkillSave("project_skills_admin", { action: "create", skill: "example" })).toBe(false);
  });
});

describe("detectToolFailure — expected answers that are not faults (v0.3.282 shakedown)", () => {
  // v0.3.282 shakedown: the save-a-lesson nudge fired on `which` exiting 1 for
  // a program that is not installed. The exit code is the probe's answer.
  it("treats a probe that answered with its exit code alone as expected", () => {
    for (const [command, exitCode] of [["which gemini", 1], ["test -f REVIEW.md", 1], ["grep -q zz notes.md", 1]] as const) {
      const exitLine = `(Command exited with code ${exitCode})`;
      const failure = detectToolFailure({
        toolName: "exec",
        isError: false,
        details: { status: "completed", exitCode, aggregated: `\n\n${exitLine}` },
        content: [{ type: "text", text: `[workspace: Testing Workspace]\n\n${exitLine}` }],
      });
      expect(failure, command).toEqual({ summary: expect.stringContaining(exitLine), exploratory: true });
    }
  });

  it("keeps the nudge for a command that printed an error before exiting non-zero", () => {
    const failure = detectToolFailure({
      toolName: "exec",
      isError: false,
      details: {
        status: "completed",
        exitCode: 1,
        aggregated: "Traceback (most recent call last):\nValueError: bad header\n\n(Command exited with code 1)",
      },
      content: [{
        type: "text",
        text: "Traceback (most recent call last):\nValueError: bad header\n\n(Command exited with code 1)",
      }],
    });
    expect(failure?.exploratory).toBe(false);
  });

  it("keeps the nudge for a command exec reports as failed, silent or not", () => {
    const failure = detectToolFailure({
      toolName: "exec",
      isError: true,
      details: { status: "failed", exitCode: 127, aggregated: "" },
      content: [{ type: "text", text: "sh: 1: gemini: not found\n\nCommand not found" }],
    });
    expect(failure?.exploratory).toBe(false);
  });

  it("treats a read of a file that is not there as expected, and other read errors as faults", () => {
    // The flowdown pre-flight reads REVIEW.md before it has written one.
    expect(
      detectToolFailure({
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "ENOENT: no such file or directory, access '/ws/flows/x/REVIEW.md'" }],
      })?.exploratory,
    ).toBe(true);
    expect(
      detectToolFailure({
        toolName: "read",
        isError: false,
        details: { status: "error", tool: "read", error: "ENOENT: no such file or directory, access '/ws/REVIEW.md'" },
      })?.exploratory,
    ).toBe(true);
    expect(
      detectToolFailure({
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "EACCES: permission denied, open '/ws/secret.md'" }],
      })?.exploratory,
    ).toBe(false);
    // The errno is read for the file-reading tool only: a shell's missing
    // file stays a fault unless it answered with its exit code alone.
    expect(
      detectToolFailure({
        toolName: "write",
        isError: true,
        content: [{ type: "text", text: "ENOENT: no such file or directory, open '/ws/missing/dir/x.md'" }],
      })?.exploratory,
    ).toBe(false);
  });
});
