import { describe, expect, it } from "vitest";
import { buildExecForegroundResult } from "./bash-tools.exec.js";

describe("vault-bound exec results", () => {
  it("gives the agent the opaque session ID it needs to release a completed use", () => {
    const result = buildExecForegroundResult({
      outcome: {
        status: "completed",
        exitCode: 0,
        exitSignal: null,
        durationMs: 12,
        aggregated: '{"ok":true}',
        timedOut: false,
      },
      vaultUse: {
        bindingId: "binding-1",
        sessionId: "vault-session-1",
        environment: {
          EASY_VAULT_CAPABILITY: "vault-session:opaque-capability",
          EXAMPLE_API_KEY: "easy-vault:vault-session-1", // secret-scan-ok: synthetic marker
        },
      },
    });

    const text = (result.content[0] as { text?: string }).text ?? "";
    expect(text).toContain('{"ok":true}');
    expect(text).toContain('sessionId: "vault-session-1"');
    expect(text).toContain("oc_vault");
    expect(text).not.toContain("opaque-capability");
    expect(text).not.toContain("EXAMPLE_API_KEY");
    expect(result.details).toMatchObject({
      vaultBindingId: "binding-1",
      vaultSessionId: "vault-session-1",
    });
  });
});
