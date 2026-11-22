import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  readHarnessSessionRun,
  resetHarnessSessionCredentialsForTests,
} from "../harness-session/credential.js";
import { requireHarnessSessionStanding } from "./session-standing.js";

/**
 * A session tool's refusal of a harness session that no longer stands as its credential was bound (a move's row
 * written before its re-mint, say) revokes the credential and leaves the run standing, so the same harness process
 * keeps Arc's MCP once it is minted again (security review of lane L, M1; `harness-session/credential.ts`, "One run
 * of the harness").
 */

const standing = vi.hoisted(() => ({ ok: false }));
vi.mock("../harness-session/standing.js", () => ({
  readHarnessSessionStanding: () =>
    standing.ok ? { ok: true, displayName: "robin" } : { ok: false, reason: "starter_changed" },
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
});

describe("a session tool's standing check", () => {
  it("refuses a session that no longer stands, revoking its credential and keeping its run", () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
    const run = readHarnessSessionRun(SESSION);
    expect(() => requireHarnessSessionStanding(PRINCIPAL, "refused")).toThrow("refused");
    expect(readHarnessSessionMcpAccess(SESSION)).toBeUndefined();
    expect(readHarnessSessionRun(SESSION)).toBe(run);
    // Minted again for the new manager, the same run goes on.
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:other", agent: "claude" });
    expect(readHarnessSessionMcpAccess(SESSION)?.harnessRun).toBe(run);
  });

  it("answers the name of a session that stands, and revokes nothing", () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "claude" });
    standing.ok = true;
    expect(requireHarnessSessionStanding(PRINCIPAL, "refused")).toBe("robin");
    expect(readHarnessSessionMcpAccess(SESSION)).toBeDefined();
  });
});
