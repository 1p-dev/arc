import { describe, expect, it } from "vitest";
import { formatAcpRuntimeErrorText } from "./error-text.js";
import { AcpRuntimeError } from "./errors.js";

describe("formatAcpRuntimeErrorText", () => {
  it("adds actionable next steps for known ACP runtime error codes", () => {
    const text = formatAcpRuntimeErrorText(new AcpRuntimeError("ACP_BACKEND_MISSING", "backend missing"));
    expect(text).toContain("ACP error (ACP_BACKEND_MISSING): backend missing");
    expect(text).toContain("next:");
  });

  // A harness can refuse a value it once accepted (codex's effort after the
  // routed model changes), so the hint must not say the control is unsupported.
  it("points a refused control or value at /acp status, not at another command", () => {
    const text = formatAcpRuntimeErrorText(
      new AcpRuntimeError(
        "ACP_BACKEND_UNSUPPORTED_CONTROL",
        'codex rejected session/set_config_option for "reasoning_effort"="xhigh"',
      ),
    );
    expect(text).toContain("next: The harness refused that control or its value");
    expect(text).toContain("`/acp status`");
    expect(text).not.toContain("does not support that control");
  });

  it("returns consistent ACP error envelope for runtime failures", () => {
    const text = formatAcpRuntimeErrorText(new AcpRuntimeError("ACP_TURN_FAILED", "turn failed"));
    expect(text).toContain("ACP error (ACP_TURN_FAILED): turn failed");
    expect(text).toContain("next:");
  });
});
