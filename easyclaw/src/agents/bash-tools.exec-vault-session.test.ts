import { describe, expect, it } from "vitest";
import { buildExecForegroundResult } from "./bash-tools.exec.js";

describe("vault-bound exec results", () => {
  it("returns command output without exposing internal binding or session state", () => {
    const result = buildExecForegroundResult({
      outcome: {
        status: "completed",
        exitCode: 0,
        exitSignal: null,
        durationMs: 12,
        aggregated: '{"ok":true}',
        timedOut: false,
      },
    });

    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain('{"ok":true}');
    expect(text).not.toContain("sessionId");
    expect(text).not.toContain("oc_vault");
    expect(result.details).not.toHaveProperty("vaultBindingId");
    expect(result.details).not.toHaveProperty("vaultSessionId");
  });
});
