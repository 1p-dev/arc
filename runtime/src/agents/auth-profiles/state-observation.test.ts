// The auth single-store auto-detects ON from the dev box's real
// ~/.openclaw auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

import { afterEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { logAuthProfileFailureStateChange } from "./state-observation.js";

afterEach(() => {
  setLoggerOverride(null);
  resetLogger();
});

describe("logAuthProfileFailureStateChange", () => {
  it("sanitizes consoleMessage fields before logging", () => {
    // The logger colourizes on rich consoles (TERM/COLORTERM), which would put
    // legitimate ANSI codes in the line. Pin colours off so the escape-code
    // assertions test the sanitization of the INJECTED sequences only.
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("FORCE_COLOR", "");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setLoggerOverride({ level: "silent", consoleLevel: "warn" });

    logAuthProfileFailureStateChange({
      runId: "run-1\nforged\tentry\rtest",
      profileId: "openai:profile-1",
      provider: "openai\u001b]8;;https://evil.test\u0007",
      reason: "overloaded",
      previous: undefined,
      next: {
        errorCount: 1,
        cooldownUntil: 1_700_000_060_000,
        failureCounts: { overloaded: 1 },
      },
      now: 1_700_000_000_000,
    });

    const consoleLine = warnSpy.mock.calls[0]?.[0];
    expect(typeof consoleLine).toBe("string");
    expect(consoleLine).toContain("runId=run-1 forged entry test");
    expect(consoleLine).toContain("provider=openai]8;;https://evil.test");
    expect(consoleLine).not.toContain("\n");
    expect(consoleLine).not.toContain("\r");
    expect(consoleLine).not.toContain("\t");
    expect(consoleLine).not.toContain("\u001b");
  });
});
