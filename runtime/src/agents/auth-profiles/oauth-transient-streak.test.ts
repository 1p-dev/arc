import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthRefreshFailureState } from "./types.js";

// Operator ruling (#14, 2026-10-19): transient refresh failures keep retrying
// hourly, and the operator is told once when a credential has kept failing
// transiently for a day. These tests pin the run bookkeeping as pure functions,
// then drive the real store-backed refresh coordinator with a stubbed exchange
// (no request leaves the process) through a day of failures, a restart and a
// success.

const previousEnv = {
  PLAYER_ONE_AUTH_SINGLE_STORE: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
  PLAYER_ONE_AGENT_DIR: process.env.PLAYER_ONE_AGENT_DIR,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
};
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const {
  computeOAuthRefreshFailureState,
  computeOAuthRefreshInFlightState,
  __testing: failureTesting,
} = await import("./oauth-refresh-failure.js");
const {
  __testing: streakTesting,
  OAUTH_TRANSIENT_STREAK_NOTICE_AFTER_MS,
  onOAuthTransientStreak,
} = await import("./oauth-transient-streak.js");
const { refreshOAuthProfileWithLock } = await import("./profiles.js");
const { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStore } = await import("./store.js");

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;

/** One failed attempt as the coordinator records it: checkpoint, then failure. */
function failedAttempt(existing: OAuthRefreshFailureState | undefined, now: number, hash = "hash-a") {
  const inFlight = computeOAuthRefreshInFlightState({ existing, credentialHash: hash, attemptId: `a-${now}`, now });
  return computeOAuthRefreshFailureState({
    existing: inFlight,
    credentialHash: hash,
    error: Object.assign(new Error("HTTP 503"), { status: 503 }),
    now,
  });
}

describe("the transient failure run (pure)", () => {
  it("starts at the first failure and records the notice at the first failure a day in, once", () => {
    expect(OAUTH_TRANSIENT_STREAK_NOTICE_AFTER_MS).toBe(24 * HOUR);
    const first = failedAttempt(undefined, T0);
    expect(first).toMatchObject({ kind: "transient", firstFailedAt: T0 });
    expect(first.transientNoticeAt).toBeUndefined();

    const almost = failedAttempt(first, T0 + 24 * HOUR - 1);
    expect(almost.transientNoticeAt).toBeUndefined();

    const day = failedAttempt(almost, T0 + 24 * HOUR);
    expect(day).toMatchObject({ firstFailedAt: T0, transientNoticeAt: T0 + 24 * HOUR });

    const later = failedAttempt(day, T0 + 30 * HOUR);
    expect(later).toMatchObject({ firstFailedAt: T0, transientNoticeAt: T0 + 24 * HOUR });
  });

  it("starts a new run for a new credential", () => {
    const notified = failedAttempt(failedAttempt(undefined, T0), T0 + 25 * HOUR);
    expect(notified.transientNoticeAt).toBe(T0 + 25 * HOUR);
    const replaced = failedAttempt(notified, T0 + 26 * HOUR, "hash-b");
    expect(replaced.firstFailedAt).toBe(T0 + 26 * HOUR);
    expect(replaced.transientNoticeAt).toBeUndefined();
  });

  it("counts a run an older build recorded from its last failure, never earlier", () => {
    const older: OAuthRefreshFailureState = {
      credentialHash: "hash-a",
      kind: "transient",
      attemptCount: 30,
      failedAt: T0,
      retryAt: T0 + HOUR,
    };
    expect(failedAttempt(older, T0 + 23 * HOUR).transientNoticeAt).toBeUndefined();
    expect(failedAttempt(older, T0 + 24 * HOUR)).toMatchObject({
      firstFailedAt: T0,
      transientNoticeAt: T0 + 24 * HOUR,
    });
  });

  it("never records the notice on a terminal failure or a first attempt's checkpoint", () => {
    const run = failedAttempt(undefined, T0);
    const terminal = computeOAuthRefreshFailureState({
      existing: run,
      credentialHash: "hash-a",
      error: new Error("rejected"),
      now: T0 + 30 * HOUR,
      forceTerminal: true,
    });
    expect(terminal.kind).toBe("terminal");
    expect(terminal.transientNoticeAt).toBeUndefined();

    const checkpoint = computeOAuthRefreshInFlightState({
      existing: undefined,
      credentialHash: "hash-a",
      attemptId: "a",
      now: T0,
    });
    expect(checkpoint.firstFailedAt).toBeUndefined();
  });
});

describe("the day-long transient notice through the store-backed coordinator", () => {
  const profileId = "xai:default";
  let root: string;
  let agentDir: string;
  let events: Array<{ profileId: string; failingSinceMs: number; atMs: number }>;
  let unsubscribe: () => void;

  function writeExpiredProfile(): void {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      `${JSON.stringify({
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "xai",
            access: "old-access",
            refresh: "old-refresh",
            expires: T0 - HOUR,
          },
        },
      })}\n`,
      "utf8",
    );
  }

  async function attempt(at: number, outcome: "fail" | "succeed") {
    vi.setSystemTime(at);
    return await refreshOAuthProfileWithLock({
      profileId,
      provider: "xai",
      agentDir,
      exchange: async () => {
        if (outcome === "fail") {
          throw Object.assign(new Error("HTTP 503 from token endpoint"), { status: 503 });
        }
        return { access: "fresh-access", refresh: "fresh-refresh", expires: at + 2 * HOUR };
      },
    });
  }

  function storedRun(): OAuthRefreshFailureState | undefined {
    clearRuntimeAuthProfileStoreSnapshots();
    return loadAuthProfileStore({ mode: "canonical-no-external-sync" }).usageStats?.[profileId]?.oauthRefreshFailure;
  }

  /** What a process restart forgets: everything that is not on disk. */
  function restart(): void {
    streakTesting.forgetAnnounced();
    failureTesting.clearTerminalBlocks();
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-transient-streak-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeExpiredProfile();
    clearRuntimeAuthProfileStoreSnapshots();
    events = [];
    unsubscribe = onOAuthTransientStreak((event) => {
      events.push({ profileId: event.profileId, failingSinceMs: event.failingSinceMs, atMs: event.atMs });
    });
  });

  afterEach(() => {
    unsubscribe();
    streakTesting.reset();
    failureTesting.clearTerminalBlocks();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("fires once at a day, not before, not twice, and not again after a restart", async () => {
    for (const hours of [0, 12, 23]) {
      expect((await attempt(T0 + hours * HOUR, "fail")).status).toBe("exchange_failed");
    }
    expect(events).toEqual([]);

    await attempt(T0 + 24 * HOUR, "fail");
    expect(events).toEqual([{ profileId, failingSinceMs: T0, atMs: T0 + 24 * HOUR }]);

    await attempt(T0 + 25 * HOUR, "fail");
    restart();
    await attempt(T0 + 26 * HOUR, "fail");
    expect(events).toHaveLength(1);
    // Still retrying, with the run and its notice on disk.
    expect(storedRun()).toMatchObject({
      kind: "transient",
      firstFailedAt: T0,
      transientNoticeAt: T0 + 24 * HOUR,
      retryAt: T0 + 27 * HOUR,
    });
  });

  it("remembers the run across a restart before the day is up", async () => {
    await attempt(T0, "fail");
    await attempt(T0 + 12 * HOUR, "fail");
    restart();
    await attempt(T0 + 24 * HOUR, "fail");
    expect(events).toEqual([{ profileId, failingSinceMs: T0, atMs: T0 + 24 * HOUR }]);
  });

  it("is cleared by a success, so a later run is told about again", async () => {
    await attempt(T0, "fail");
    await attempt(T0 + 24 * HOUR, "fail");
    expect(events).toHaveLength(1);

    expect((await attempt(T0 + 25 * HOUR, "succeed")).status).toBe("updated");
    expect(storedRun()).toBeUndefined();

    // The rotated credential starts failing: a new run, a new day.
    const t1 = T0 + 27 * HOUR;
    await attempt(t1, "fail");
    await attempt(t1 + 23 * HOUR, "fail");
    expect(events).toHaveLength(1);
    await attempt(t1 + 24 * HOUR, "fail");
    expect(events).toEqual([
      { profileId, failingSinceMs: T0, atMs: T0 + 24 * HOUR },
      { profileId, failingSinceMs: t1, atMs: t1 + 24 * HOUR },
    ]);
  });
});
