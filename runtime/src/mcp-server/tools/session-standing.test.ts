import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  readHarnessSessionRun,
  resetHarnessSessionCredentialsForTests,
} from "../harness-session/credential.js";
import { requireHarnessSessionStanding } from "./session-standing.js";

/**
 * A session tool's refusal of a harness session that no longer stands as its credential was bound revokes the
 * credential. A changed starter (a move's row written before its re-mint) leaves the run standing, so the same harness
 * process keeps Arc's MCP once it is minted again; a session that is gone or a harness turned off ends the run
 * (security review of lane L, M1 and its low; `harness-session/credential.ts`, "One run of the harness").
 */

const standing = vi.hoisted(() => ({ ok: false, reason: "starter_changed" }));
vi.mock("../harness-session/standing.js", () => ({
  readHarnessSessionStanding: () =>
    standing.ok ? { ok: true, displayName: "robin" } : { ok: false, reason: standing.reason },
}));

const SESSION = "agent:robin:acp:33333333-3333-4333-8333-333333333333";
const PRINCIPAL = {
  credentialId: "hs_fixture",
  sessionKey: SESSION,
  agentId: "robin",
  starterSessionKey: "agent:main:main",
  agent: "claude",
};

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  standing.ok = false;
  standing.reason = "starter_changed";
});

describe("a session tool's standing check", () => {
  it("refuses a session whose starter changed, revoking its credential and keeping its run", () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
    const run = readHarnessSessionRun(SESSION);
    expect(() => requireHarnessSessionStanding(PRINCIPAL, "refused")).toThrow("refused");
    expect(readHarnessSessionMcpAccess(SESSION)).toBeUndefined();
    expect(readHarnessSessionRun(SESSION)).toBe(run);
    // Minted again for the new manager, the same run goes on.
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:other", agent: "claude" });
    expect(readHarnessSessionMcpAccess(SESSION)?.harnessRun).toBe(run);
  });

  it.each(["session_gone", "harness_off"])(
    "refuses a session for %s, revoking its credential and ending its run",
    (reason) => {
      ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
      const run = readHarnessSessionRun(SESSION);
      standing.reason = reason;
      expect(() => requireHarnessSessionStanding(PRINCIPAL, "refused")).toThrow("refused");
      expect(readHarnessSessionMcpAccess(SESSION)).toBeUndefined();
      expect(readHarnessSessionRun(SESSION)).toBeUndefined();
      // Turned on again, the next mint is another run: a process the manager never closed gets nothing back.
      ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
      expect(readHarnessSessionMcpAccess(SESSION)?.harnessRun).not.toBe(run);
    },
  );

  it("answers the name of a session that stands, and revokes nothing", () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
    standing.ok = true;
    expect(requireHarnessSessionStanding(PRINCIPAL, "refused")).toBe("robin");
    expect(readHarnessSessionMcpAccess(SESSION)).toBeDefined();
  });
});
