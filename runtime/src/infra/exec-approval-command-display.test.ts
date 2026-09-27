import { describe, expect, it } from "vitest";
import {
  renderExecApprovalCommandText,
  resolveExecApprovalCommandDisplay,
  sanitizeExecApprovalDisplayText,
  withoutExecApprovalCommandReference,
} from "./exec-approval-command-display.js";

describe("sanitizeExecApprovalDisplayText", () => {
  it("escapes unicode format characters but leaves other text intact", () => {
    expect(sanitizeExecApprovalDisplayText("echo hi\u200Bthere")).toBe("echo hi\\u{200B}there");
  });

  it("escapes visually blank hangul filler characters used for spoofing", () => {
    expect(sanitizeExecApprovalDisplayText("date\u3164\uFFA0\u115F\u1160가")).toBe(
      "date\\u{3164}\\u{FFA0}\\u{115F}\\u{1160}가",
    );
  });
});

describe("resolveExecApprovalCommandDisplay", () => {
  it("prefers explicit command fields and drops identical previews after trimming", () => {
    expect(
      resolveExecApprovalCommandDisplay({
        command: "echo hi",
        commandPreview: "  echo hi  ",
        host: "gateway",
      }),
    ).toEqual({
      commandText: "echo hi",
      commandPreview: null,
    });
  });

  // The `systemRunPlan` fallback is the one place this function still sees a
  // RAW command, so #682 makes it render rather than echo. The `command` field
  // above it was already rendered when the record was created and is only
  // escaped again here.
  it("renders the raw node systemRunPlan fallback and sanitizes preview text", () => {
    expect(
      resolveExecApprovalCommandDisplay({
        command: "",
        host: "node",
        systemRunPlan: {
          argv: ["python3", "-c", "print(1)"],
          cwd: null,
          commandText: 'python3 -c "print(1)"',
          commandPreview: "print\u200B(1)",
          agentId: null,
          sessionKey: null,
        },
      }),
    ).toEqual({
      // `print(1)` is not a secret-looking literal (2026-09-08 ruling), so the
      // fallback renders it as itself and still names the command by hash.
      commandText: 'python3 -c "print(1)" [#5803c49d]',
      commandPreview: "print\\u{200B}(1)",
    });
  });

  it("ignores systemRunPlan fallback for non-node hosts", () => {
    expect(
      resolveExecApprovalCommandDisplay({
        command: "",
        host: "sandbox",
        systemRunPlan: {
          argv: ["echo", "hi"],
          cwd: null,
          commandText: "echo hi",
          commandPreview: "echo hi",
          agentId: null,
          sessionKey: null,
        },
      }),
    ).toEqual({
      commandText: "",
      commandPreview: null,
    });
  });
});

// The chat approval message shows the command without its `[#hash]`
// reference (the operator saw "nproc [#edfdf7c4]" on mai, 2026-09-27); the
// buttons carry the approval's id. The card and a typed /approve keep it.
describe("withoutExecApprovalCommandReference", () => {
  it("drops the reference the rendered command ends with, and only that", () => {
    const rendered = renderExecApprovalCommandText("nproc");
    expect(rendered).toMatch(/^nproc \[#[0-9a-f]+\]$/);
    expect(withoutExecApprovalCommandReference(rendered)).toBe("nproc");
    expect(withoutExecApprovalCommandReference("echo [#abc] done")).toBe("echo [#abc] done");
    expect(withoutExecApprovalCommandReference("ls -la")).toBe("ls -la");
  });
});
