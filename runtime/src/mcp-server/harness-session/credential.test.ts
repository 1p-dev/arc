import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureHarnessSessionCredential,
  HARNESS_SESSION_TOKEN_PREFIX,
  readHarnessSessionMcpAccess,
  readHarnessSessionRun,
  rebindHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
  resolveHarnessSessionToken,
  revokeHarnessSessionCredential,
} from "./credential.js";

const SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const STARTER = "agent:main:main";

function mint(overrides: Partial<Parameters<typeof ensureHarnessSessionCredential>[0]> = {}) {
  return ensureHarnessSessionCredential({
    sessionKey: SESSION,
    starterSessionKey: STARTER,
    agent: "claude",
    ...overrides,
  });
}

function tokenOf(sessionKey = SESSION): string {
  const access = readHarnessSessionMcpAccess(sessionKey);
  if (!access) {
    throw new Error("the session has no credential");
  }
  return access.token;
}

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  vi.useRealTimers();
});

describe("a harness session's MCP credential", () => {
  it("identifies its one session and starter, and never reads as an API key", () => {
    const { credentialId, minted } = mint();
    const token = tokenOf();

    expect(minted).toBe(true);
    expect(token.startsWith(HARNESS_SESSION_TOKEN_PREFIX)).toBe(true);
    expect(token.startsWith("ek_")).toBe(false);
    expect(token.length).toBeGreaterThan(40);
    const verdict = resolveHarnessSessionToken(token);
    expect(verdict).toEqual({
      kind: "live",
      principal: { credentialId, sessionKey: SESSION, agentId: "claude", starterSessionKey: STARTER, agent: "claude" },
    });
    // What the route hands the tools carries no secret.
    expect(JSON.stringify(verdict)).not.toContain(token);
    expect(credentialId).not.toContain(token);
  });

  it("is kept for every later start of the same runtime, not minted again", () => {
    const first = mint();
    const token = tokenOf();
    const again = mint();

    expect(again).toEqual({ credentialId: first.credentialId, minted: false });
    expect(tokenOf()).toBe(token);
  });

  it("has no clock: a session coding for days keeps it", () => {
    vi.useFakeTimers();
    mint();
    const token = tokenOf();
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000);

    expect(resolveHarnessSessionToken(token).kind).toBe("live");
    expect(mint().minted).toBe(false);
  });

  it("is minted for a session nobody started, as its agent with no starter, and its agent is the key's, never a caller's", () => {
    const opened = "agent:robin:acp:22222222-2222-4222-8222-222222222222";
    const { credentialId } = mint({ sessionKey: opened, starterSessionKey: undefined });
    expect(resolveHarnessSessionToken(tokenOf(opened))).toEqual({
      kind: "live",
      principal: { credentialId, sessionKey: opened, agentId: "robin", agent: "claude" },
    });
  });

  it("is replaced when a session nobody started is given a starter", () => {
    mint({ starterSessionKey: undefined });
    const old = tokenOf();
    expect(mint().minted).toBe(true);
    expect(resolveHarnessSessionToken(old)).toEqual({ kind: "ended" });
  });

  it.each([
    ["another starter", { starterSessionKey: "agent:main:aa:other" }],
    ["another harness", { agent: "codex" }],
  ])("is replaced when the session is bound to %s, and the old one dies in the same step", (_label, change) => {
    mint();
    const old = tokenOf();
    const replaced = mint(change);
    const fresh = tokenOf();

    expect(replaced.minted).toBe(true);
    expect(fresh).not.toBe(old);
    expect(resolveHarnessSessionToken(old)).toEqual({ kind: "ended" });
    expect(resolveHarnessSessionToken(fresh).kind).toBe("live");
  });

  it("ends when revoked, and a start after that gets a new one", () => {
    const { credentialId } = mint();
    const old = tokenOf();

    expect(revokeHarnessSessionCredential(SESSION)).toBe(credentialId);
    expect(readHarnessSessionMcpAccess(SESSION)).toBeUndefined();
    expect(resolveHarnessSessionToken(old)).toEqual({ kind: "ended" });
    expect(revokeHarnessSessionCredential(SESSION)).toBeUndefined();

    expect(mint().minted).toBe(true);
    expect(tokenOf()).not.toBe(old);
    expect(resolveHarnessSessionToken(old)).toEqual({ kind: "ended" });
  });

  it("keeps its harness run through a move, and starts another after a revoke or for another harness (review of lane L, M1)", () => {
    const runOf = () => readHarnessSessionMcpAccess(SESSION)?.harnessRun;
    mint();
    const first = runOf();
    expect(first).toMatch(/^hr_/u);

    // A move re-mints for the same harness process: a new token, the same run.
    const before = tokenOf();
    rebindHarnessSessionCredential(SESSION, "agent:main:other");
    expect(tokenOf()).not.toBe(before);
    expect(runOf()).toBe(first);
    mint({ starterSessionKey: STARTER });
    expect(runOf()).toBe(first);

    // A revoke ends the run: the next mint is for another process.
    revokeHarnessSessionCredential(SESSION);
    mint();
    const second = runOf();
    expect(second).not.toBe(first);

    // Another harness on the same session is another process too.
    mint({ agent: "codex" });
    expect(runOf()).not.toBe(second);
  });

  it("keeps its run through a revoke that leaves it standing, re-minted by a move or the next turn, and ends it with the manager's", () => {
    const runOf = () => readHarnessSessionMcpAccess(SESSION)?.harnessRun;
    mint();
    const first = runOf();

    // A session tool's refusal: the credential goes, the run stands, and nothing answers until a re-mint.
    revokeHarnessSessionCredential(SESSION, Date.now(), { keepRun: true });
    expect(readHarnessSessionMcpAccess(SESSION)).toBeUndefined();
    expect(readHarnessSessionRun(SESSION)).toBe(first);
    // A move's follow-up re-mints for the same process at once, in the same run.
    expect(rebindHarnessSessionCredential(SESSION, "agent:main:other")).toBeDefined();
    expect(runOf()).toBe(first);
    // So does the next turn's mint after another such refusal.
    revokeHarnessSessionCredential(SESSION, Date.now(), { keepRun: true });
    mint();
    expect(runOf()).toBe(first);

    // The manager lets the runtime go: the run ends, credential or none, and the next mint is another run.
    revokeHarnessSessionCredential(SESSION, Date.now(), { keepRun: true });
    revokeHarnessSessionCredential(SESSION);
    expect(readHarnessSessionRun(SESSION)).toBeUndefined();
    expect(rebindHarnessSessionCredential(SESSION, "agent:main:main")).toBeUndefined();
    mint();
    expect(runOf()).not.toBe(first);
  });

  it("is one per session: two sessions never share a token or reach each other's", () => {
    mint();
    const other = "agent:codex:acp:22222222-2222-4222-8222-222222222222";
    mint({ sessionKey: other, agent: "codex" });

    expect(tokenOf()).not.toBe(tokenOf(other));
    const verdict = resolveHarnessSessionToken(tokenOf(other));
    expect(verdict.kind === "live" && verdict.principal.sessionKey).toBe(other);
    revokeHarnessSessionCredential(other);
    expect(resolveHarnessSessionToken(tokenOf()).kind).toBe("live");
  });

  it.each([
    "",
    "eh_",
    "eh_not-one-this-process-minted",
    "ek_an-api-key",
    `${HARNESS_SESSION_TOKEN_PREFIX}${"A".repeat(43)}`,
  ])("answers %j as unknown", (token) => {
    mint();
    expect(resolveHarnessSessionToken(token)).toEqual({ kind: "unknown" });
  });

  it("forgets every token a process minted when it starts again", () => {
    mint();
    const token = tokenOf();
    // A gateway restart starts from an empty registry; nothing is on disk.
    resetHarnessSessionCredentialsForTests();
    expect(resolveHarnessSessionToken(token)).toEqual({ kind: "unknown" });
  });

  it("is one per session however its key is spelled, so a revoke never misses it", () => {
    mint();
    const token = tokenOf();

    expect(mint({ sessionKey: ` ${SESSION.toUpperCase()} ` }).minted).toBe(false);
    expect(readHarnessSessionMcpAccess(SESSION.toUpperCase())?.token).toBe(token);
    revokeHarnessSessionCredential(SESSION.toUpperCase());
    expect(resolveHarnessSessionToken(token)).toEqual({ kind: "ended" });
  });
});
