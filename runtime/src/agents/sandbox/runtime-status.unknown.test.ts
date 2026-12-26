import { describe, expect, it } from "vitest";
import { sessionSandboxedOrUnknown } from "./runtime-status.js";

// Whether a session is sandboxed, for what its agent may read: a check that fails answers as sandboxed.
describe("sessionSandboxedOrUnknown", () => {
  const status = (sandboxed: boolean) => (() => ({ sandboxed })) as never;

  it("answers as the check does", () => {
    expect(sessionSandboxedOrUnknown({ sessionKey: "agent:main:main" }, status(true))).toBe(true);
    expect(sessionSandboxedOrUnknown({ sessionKey: "agent:main:main" }, status(false))).toBe(false);
  });

  it("answers sandboxed when the check fails", () => {
    const failing = (() => {
      throw new Error("config unreadable");
    }) as never;
    expect(sessionSandboxedOrUnknown({ sessionKey: "agent:main:main" }, failing)).toBe(true);
  });

  it("judges a run with no session key by its session id", () => {
    const cfg = { agents: { defaults: { sandbox: { mode: "all" as const } } } };
    expect(sessionSandboxedOrUnknown({ cfg, sessionId: "session-1" })).toBe(true);
    expect(sessionSandboxedOrUnknown({ cfg, sessionKey: "  ", sessionId: "session-1" })).toBe(true);
    expect(sessionSandboxedOrUnknown({ cfg: {}, sessionId: "session-1" })).toBe(false);
  });
});
