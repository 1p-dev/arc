import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR } from "../utils.js";
import {
  CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS,
  CHROME_MCP_PRESSURE_IDLE_MS,
  CHROME_MCP_SWEEP_INTERVAL_MS,
  clearRecentBrowserSessionReleasesForTests,
  listRecentBrowserSessionReleases,
  managedBrowserReleaseNote,
  runChromeMcpSweep,
  selectChromeMcpSweepCandidates,
  selectNativeBrowserSweepCandidates,
  startChromeMcpSweeper,
  type BrowserSweepGovernorStatus,
  type ChromeMcpSweepCandidates,
  type ChromeMcpSweepOperations,
  type ChromeMcpSweepResult,
  type NativeBrowserSweepOperations,
} from "./chrome-mcp-sweeper.js";
import { resolveBrowserConfig } from "./config.js";
import type { NativeBrowserRuntimeInfo } from "./server-context.types.js";

const sweeperMocks = {
  closeSession: vi.fn(),
  getGovernorStatus: vi.fn(),
  listFootprint: vi.fn(),
  listSessions: vi.fn(),
  reapOrphans: vi.fn(),
  recordResourceEvent: vi.fn(),
};

const nativeMocks = {
  listRuntimes: vi.fn<NativeBrowserSweepOperations["listRuntimes"]>(),
  stopRuntime: vi.fn<NativeBrowserSweepOperations["stopRuntime"]>(),
};

const NOW_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const MANAGED_ROOT = path.join(CONFIG_DIR, "browser");
// These sweep tests are about how the tiers interact, not about the shipped default, so
// they pin their own Tier 1 bar well above the Tier 2 pressure band (30 min). Inheriting
// the config default instead would collapse the two tiers whenever that default moves --
// it already dropped from 6h to 1h, which silently folded every Tier 2 fixture into Tier 1.
const TIER1_IDLE_HOURS = 6;
type Session = ChromeMcpSweepCandidates["tier1"][number];

function session(overrides: Partial<Session> = {}): Session {
  const idleMs = overrides.idleMs ?? HOUR_MS;
  return {
    profile: "research",
    userDataDir: path.join(MANAGED_ROOT, "research", "user-data"),
    transportPid: 400,
    createdAtMs: NOW_MS - 2 * HOUR_MS,
    lastUsedAtMs: NOW_MS - idleMs,
    ageMs: 2 * HOUR_MS,
    idleMs,
    ready: true,
    activeCalls: 0,
    ...overrides,
  };
}

function runtime(overrides: Partial<NativeBrowserRuntimeInfo> = {}): NativeBrowserRuntimeInfo {
  const idleMs = overrides.idleMs ?? HOUR_MS;
  return {
    profile: "easy",
    userDataDir: path.join(MANAGED_ROOT, "openclaw", "user-data"),
    pid: 4242,
    startedAtMs: NOW_MS - 2 * HOUR_MS,
    lastUsedAtMs: NOW_MS - idleMs,
    ageMs: 2 * HOUR_MS,
    idleMs,
    activeCalls: 0,
    connectionCount: 0,
    visualBackend: false,
    ...overrides,
  };
}

function governor(overrides: Partial<BrowserSweepGovernorStatus> = {}): BrowserSweepGovernorStatus {
  return {
    enabled: true,
    mode: "enforce",
    posture: "normal",
    stale: false,
    ...overrides,
  };
}

function resolved(options?: { enabled?: boolean; idleHours?: number }) {
  return resolveBrowserConfig({
    idleFailsafe: {
      enabled: options?.enabled,
      idleHours: options?.idleHours ?? TIER1_IDLE_HOURS,
    },
  });
}

function runSweep(params: Parameters<typeof runChromeMcpSweep>[0]) {
  return runChromeMcpSweep(params, {
    closeSession: sweeperMocks.closeSession,
    getGovernorStatus: sweeperMocks.getGovernorStatus,
    listFootprint: sweeperMocks.listFootprint,
    listSessions: sweeperMocks.listSessions,
    reapOrphans: sweeperMocks.reapOrphans,
    recordEvent: sweeperMocks.recordResourceEvent,
  } as ChromeMcpSweepOperations);
}

function runSweepWithManagedBrowsers(params: Parameters<typeof runChromeMcpSweep>[0]) {
  return runSweep({ ...params, nativeRuntimes: nativeMocks });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRecentBrowserSessionReleasesForTests();
  nativeMocks.listRuntimes.mockReturnValue([]);
  nativeMocks.stopRuntime.mockResolvedValue({ stopped: true });
  sweeperMocks.listFootprint.mockReturnValue({ pids: [], userDataDirs: [] });
  sweeperMocks.listSessions.mockReturnValue([]);
  sweeperMocks.getGovernorStatus.mockReturnValue(governor());
  sweeperMocks.reapOrphans.mockResolvedValue({ reaped: [], declined: [], remaining: [] });
  sweeperMocks.closeSession.mockResolvedValue({
    closed: true,
    ownershipProved: true,
    terminatedPids: [],
    remainingPids: [],
  });
});

describe("Chrome MCP sweep policy", () => {
  it("selects Tier 1 at the configured boundary and skips unsafe sessions", () => {
    const idleMs = 6 * HOUR_MS;
    const eligible = session({ profile: "eligible", idleMs });
    const candidates = selectChromeMcpSweepCandidates({
      sessions: [
        eligible,
        session({ profile: "below", idleMs: idleMs - 1 }),
        session({ profile: "active", idleMs, activeCalls: 1 }),
        session({ profile: "attaching", idleMs, ready: false }),
        session({ profile: "unproved", idleMs, userDataDir: undefined }),
        session({ profile: "foreign", idleMs, userDataDir: path.join(CONFIG_DIR, "foreign") }),
      ],
      managedRoot: MANAGED_ROOT,
      idleFailsafe: { enabled: true, idleMs },
      governor: governor(),
    });

    expect(candidates.tier1).toEqual([eligible]);
    expect(candidates.tier2).toBeNull();
  });

  it("disables idle tiers without disabling orphan recovery", () => {
    const candidates = selectChromeMcpSweepCandidates({
      sessions: [session({ idleMs: 24 * HOUR_MS })],
      managedRoot: MANAGED_ROOT,
      idleFailsafe: { enabled: false, idleMs: HOUR_MS },
      governor: governor({ posture: "halt" }),
    });

    expect(candidates).toEqual({ tier1: [], tier2: null });
  });

  it.each([
    [governor({ enabled: false, posture: "halt" }), false],
    [governor({ mode: "dark", posture: "halt" }), false],
    [governor({ stale: true, posture: "halt" }), false],
    [governor({ posture: "conserve" }), false],
    [governor({ posture: "shed" }), true],
    [governor({ posture: "halt" }), true],
  ] as const)("gates Tier 2 on effective enforced pressure", (status, expected) => {
    const candidates = selectChromeMcpSweepCandidates({
      sessions: [session({ idleMs: CHROME_MCP_PRESSURE_IDLE_MS })],
      managedRoot: MANAGED_ROOT,
      idleFailsafe: { enabled: true, idleMs: 6 * HOUR_MS },
      governor: status,
    });

    expect(Boolean(candidates.tier2)).toBe(expected);
  });

  it("selects only the longest-idle Tier 2 session and keeps the safety floor", () => {
    const longest = session({ profile: "longest", idleMs: 2 * HOUR_MS });
    const candidates = selectChromeMcpSweepCandidates({
      sessions: [
        session({ profile: "below-pressure", idleMs: CHROME_MCP_PRESSURE_IDLE_MS - 1 }),
        session({ profile: "eligible", idleMs: CHROME_MCP_PRESSURE_IDLE_MS }),
        longest,
        session({ profile: "below-floor", idleMs: CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS - 1 }),
      ],
      managedRoot: MANAGED_ROOT,
      idleFailsafe: { enabled: true, idleMs: 6 * HOUR_MS },
      governor: governor({ posture: "shed" }),
    });

    expect(candidates.tier2).toBe(longest);
  });
});

describe("Chrome MCP sweep execution", () => {
  it("always runs Tier 0 with live footprint exclusions", async () => {
    sweeperMocks.listFootprint.mockReturnValue({ pids: [40], userDataDirs: ["managed-live"] });
    sweeperMocks.reapOrphans.mockResolvedValue({
      reaped: [91, 92],
      declined: [],
      remaining: [],
    });

    const browserConfig = resolved({ enabled: false });
    const configuredOpenClawDir = path.join(MANAGED_ROOT, "openclaw-live", "user-data");
    browserConfig.profiles.easy!.userDataDir = configuredOpenClawDir;

    const result = await runSweep({
      resolved: browserConfig,
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.reapOrphans).toHaveBeenCalledWith({
      managedRoot: MANAGED_ROOT,
      excludePids: [40],
      excludeUserDataDirs: ["managed-live", configuredOpenClawDir],
      onWarn: expect.any(Function),
    });
    expect(result.reapedPids).toEqual([91, 92]);
    expect(sweeperMocks.listSessions).not.toHaveBeenCalled();
  });

  it("conditionally releases Tier 1 and records its exact note", async () => {
    const abandoned = session({ idleMs: 6 * HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([abandoned]);

    const result = await runSweep({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledWith(
      abandoned.profile,
      abandoned.userDataDir,
      { expectedLastUsedAtMs: abandoned.lastUsedAtMs, requireInactive: true },
    );
    expect(result.releases).toEqual([
      {
        atMs: NOW_MS,
        profile: abandoned.profile,
        tier: 1,
        note: "browser session for profile research released; pages closed, logins kept",
      },
    ]);
    expect(listRecentBrowserSessionReleases(NOW_MS)).toEqual(result.releases);
    expect(sweeperMocks.recordResourceEvent).toHaveBeenCalledWith(
      "browser-session-release",
      result.releases[0],
    );
  });

  it("does not add a Tier 2 release after Tier 1 closes against the same reading", async () => {
    const tier1 = session({ profile: "old", idleMs: 7 * HOUR_MS });
    const tier2 = session({ profile: "parked", idleMs: HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([tier1, tier2]);
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "halt" }));

    const result = await runSweep({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledTimes(1);
    expect(sweeperMocks.closeSession).toHaveBeenCalledWith(
      tier1.profile,
      tier1.userDataDir,
      expect.any(Object),
    );
    expect(result.releases.map((release) => release.tier)).toEqual([1]);
  });

  it("does not attempt Tier 2 when a Tier 1 close leaves owned survivors", async () => {
    const tier1 = session({ profile: "old", idleMs: 7 * HOUR_MS });
    const tier2 = session({ profile: "parked", idleMs: HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([tier1, tier2]);
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "halt" }));
    sweeperMocks.closeSession.mockResolvedValueOnce({
      closed: true,
      ownershipProved: true,
      terminatedPids: [401],
      remainingPids: [402],
    });

    const result = await runSweep({ resolved: resolved(), onWarn: vi.fn(), nowMs: NOW_MS });

    expect(sweeperMocks.closeSession).toHaveBeenCalledOnce();
    expect(result.releases).toEqual([]);
  });

  it("releases at most one longest-idle Tier 2 session per tick", async () => {
    const longest = session({ profile: "longest", idleMs: 2 * HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([
      session({ profile: "shorter", idleMs: HOUR_MS }),
      longest,
    ]);
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "shed" }));

    const result = await runSweep({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledTimes(1);
    expect(sweeperMocks.closeSession).toHaveBeenCalledWith(
      longest.profile,
      longest.userDataDir,
      expect.any(Object),
    );
    expect(result.releases.map((release) => release.tier)).toEqual([2]);
  });

  it("waits for a new pressure reading after Tier 0 reaps an orphan", async () => {
    sweeperMocks.reapOrphans.mockResolvedValue({
      reaped: [91],
      declined: [],
      remaining: [],
    });
    sweeperMocks.listSessions.mockReturnValue([session({ idleMs: HOUR_MS })]);
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "shed" }));

    const result = await runSweep({ resolved: resolved(), onWarn: vi.fn(), nowMs: NOW_MS });

    expect(result.reapedPids).toEqual([91]);
    expect(sweeperMocks.closeSession).not.toHaveBeenCalled();
    expect(result.releases).toEqual([]);
  });

  it("lets Tier 2 proceed when every Tier 1 conditional close is skipped", async () => {
    const tier1 = session({ profile: "changed", idleMs: 7 * HOUR_MS });
    const tier2 = session({ profile: "parked", idleMs: HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([tier1, tier2]);
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "halt" }));
    sweeperMocks.closeSession
      .mockResolvedValueOnce({
        closed: false,
        skippedReason: "activity-changed",
        ownershipProved: true,
        terminatedPids: [],
        remainingPids: [],
      })
      .mockResolvedValueOnce({
        closed: true,
        ownershipProved: true,
        terminatedPids: [],
        remainingPids: [],
      });

    const result = await runSweep({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledTimes(2);
    expect(result.releases.map((release) => release.tier)).toEqual([2]);
  });

  it("keeps only a bounded recent release history", async () => {
    sweeperMocks.listSessions.mockReturnValue(
      Array.from({ length: 21 }, (_, index) =>
        session({
          profile: `profile-${index}`,
          userDataDir: path.join(MANAGED_ROOT, `profile-${index}`, "user-data"),
          idleMs: 7 * HOUR_MS,
        }),
      ),
    );

    await runSweep({ resolved: resolved(), onWarn: vi.fn(), nowMs: NOW_MS });

    const recent = listRecentBrowserSessionReleases(NOW_MS);
    expect(recent).toHaveLength(20);
    expect(recent[0]?.profile).toBe("profile-1");
    expect(recent.at(-1)?.profile).toBe("profile-20");
    expect(listRecentBrowserSessionReleases(NOW_MS + 24 * HOUR_MS + 1)).toEqual([]);
  });
});

describe("Managed browser idle lifecycle (#621)", () => {
  it("stops an idle managed browser at Tier 1 and records the release", async () => {
    const idle = runtime({ idleMs: 6 * HOUR_MS });
    nativeMocks.listRuntimes.mockReturnValue([idle]);

    const result = await runSweepWithManagedBrowsers({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(nativeMocks.listRuntimes).toHaveBeenCalledWith(NOW_MS);
    expect(nativeMocks.stopRuntime).toHaveBeenCalledWith("easy", {
      expectedPid: idle.pid,
      expectedLastUsedAtMs: idle.lastUsedAtMs,
      requireInactive: true,
      reason: "idle-failsafe",
    });
    expect(result.releases).toEqual([
      {
        atMs: NOW_MS,
        profile: "easy",
        tier: 1,
        note: managedBrowserReleaseNote("easy"),
      },
    ]);
    expect(result.releases[0]?.note).toContain("logins kept, relaunches on the next browser call");
    expect(listRecentBrowserSessionReleases(NOW_MS)).toEqual(result.releases);
    expect(sweeperMocks.recordResourceEvent).toHaveBeenCalledWith(
      "browser-session-release",
      result.releases[0],
    );
  });

  it("never selects a managed browser that is busy, watched, foreign or still fresh", () => {
    const idleMs = 6 * HOUR_MS;
    const eligible = runtime({ profile: "eligible", idleMs });
    const candidates = selectNativeBrowserSweepCandidates({
      runtimes: [
        eligible,
        runtime({ profile: "active", idleMs, activeCalls: 1 }),
        runtime({ profile: "watched", idleMs, visualBackend: true }),
        runtime({ profile: "foreign", idleMs, userDataDir: path.join(CONFIG_DIR, "foreign") }),
        runtime({ profile: "fresh", idleMs: idleMs - 1 }),
      ],
      managedRoot: MANAGED_ROOT,
      idleFailsafe: { enabled: true, idleMs },
      governor: governor(),
    });

    expect(candidates.tier1).toEqual([eligible]);
    expect(candidates.tier2).toBeNull();
  });

  it("records nothing when the stop-time guard declines the browser", async () => {
    nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: 6 * HOUR_MS })]);
    nativeMocks.stopRuntime.mockResolvedValue({ stopped: false, skippedReason: "active" });

    const result = await runSweepWithManagedBrowsers({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(nativeMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(result.releases).toEqual([]);
    expect(sweeperMocks.recordResourceEvent).not.toHaveBeenCalled();
  });

  it.each([
    [governor({ posture: "normal" }), false],
    [governor({ posture: "conserve" }), false],
    [governor({ mode: "dark", posture: "halt" }), false],
    [governor({ posture: "shed" }), true],
    [governor({ posture: "halt" }), true],
  ] as const)(
    "releases a 30-minute-idle managed browser only under enforced pressure",
    async (status, expected) => {
      nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: CHROME_MCP_PRESSURE_IDLE_MS })]);
      sweeperMocks.getGovernorStatus.mockReturnValue(status);

      const result = await runSweepWithManagedBrowsers({
        resolved: resolved(),
        onWarn: vi.fn(),
        nowMs: NOW_MS,
      });

      expect(nativeMocks.stopRuntime).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) {
        expect(nativeMocks.stopRuntime).toHaveBeenCalledWith(
          "easy",
          expect.objectContaining({ reason: "memory-pressure" }),
        );
      }
      expect(result.releases.map((release) => release.tier)).toEqual(expected ? [2] : []);
    },
  );

  it("releases one Tier 2 browser per tick, the longest idle of either kind", async () => {
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "shed" }));
    const parkedSession = session({ profile: "parked", idleMs: HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([parkedSession]);
    nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: 2 * HOUR_MS })]);

    const first = await runSweepWithManagedBrowsers({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(nativeMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(sweeperMocks.closeSession).not.toHaveBeenCalled();
    expect(first.releases.map((release) => [release.profile, release.tier])).toEqual([["easy", 2]]);

    vi.clearAllMocks();
    sweeperMocks.getGovernorStatus.mockReturnValue(governor({ posture: "shed" }));
    sweeperMocks.listSessions.mockReturnValue([
      session({ profile: "parked", idleMs: 3 * HOUR_MS }),
    ]);
    nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: 2 * HOUR_MS })]);
    sweeperMocks.closeSession.mockResolvedValue({
      closed: true,
      ownershipProved: true,
      terminatedPids: [],
      remainingPids: [],
    });

    const second = await runSweepWithManagedBrowsers({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledOnce();
    expect(nativeMocks.stopRuntime).not.toHaveBeenCalled();
    expect(second.releases.map((release) => [release.profile, release.tier])).toEqual([
      ["parked", 2],
    ]);
  });

  it("releases every Tier 1 browser of both kinds in one tick", async () => {
    sweeperMocks.listSessions.mockReturnValue([session({ profile: "old", idleMs: 7 * HOUR_MS })]);
    nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: 7 * HOUR_MS })]);

    const result = await runSweepWithManagedBrowsers({
      resolved: resolved(),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledOnce();
    expect(nativeMocks.stopRuntime).toHaveBeenCalledOnce();
    expect(result.releases.map((release) => [release.profile, release.tier])).toEqual([
      ["old", 1],
      ["easy", 1],
    ]);
  });

  it("never inventories managed browsers while the idle failsafe is switched off", async () => {
    nativeMocks.listRuntimes.mockReturnValue([runtime({ idleMs: 24 * HOUR_MS })]);

    const result = await runSweepWithManagedBrowsers({
      resolved: resolved({ enabled: false }),
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(nativeMocks.listRuntimes).not.toHaveBeenCalled();
    expect(nativeMocks.stopRuntime).not.toHaveBeenCalled();
    expect(result.releases).toEqual([]);
  });

  it("applies a browser.idleFailsafe edit on the next tick without a restart", async () => {
    const abandoned = session({ idleMs: 2 * HOUR_MS });
    sweeperMocks.listSessions.mockReturnValue([abandoned]);
    const bootSnapshot = resolved({ idleHours: 6 });
    const live = resolved({ idleHours: 1 });

    const result = await runSweep({
      resolved: bootSnapshot,
      getResolved: () => live,
      onWarn: vi.fn(),
      nowMs: NOW_MS,
    });

    expect(sweeperMocks.closeSession).toHaveBeenCalledWith(
      abandoned.profile,
      abandoned.userDataDir,
      expect.any(Object),
    );
    expect(result.releases.map((release) => release.tier)).toEqual([1]);
  });

  it("falls back to the last known config when the live read fails", async () => {
    sweeperMocks.listSessions.mockReturnValue([session({ idleMs: 2 * HOUR_MS })]);
    const onWarn = vi.fn();

    const result = await runSweep({
      resolved: resolved({ idleHours: 6 }),
      getResolved: () => {
        throw new Error("config unreadable");
      },
      onWarn,
      nowMs: NOW_MS,
    });

    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining("last known config"));
    expect(sweeperMocks.closeSession).not.toHaveBeenCalled();
    expect(result.releases).toEqual([]);
  });
});

describe("Chrome MCP sweep timer", () => {
  it("uses one unref'ed five-minute interval and collapses overlapping ticks", async () => {
    let tick: (() => void) | undefined;
    let finishSweep: ((result: ChromeMcpSweepResult) => void) | undefined;
    const runSweep = vi.fn(
      async () =>
        await new Promise<ChromeMcpSweepResult>((resolve) => {
          finishSweep = resolve;
        }),
    );
    const unref = vi.fn();
    const timer = { unref } as unknown as NodeJS.Timeout;
    const setInterval = vi.fn((callback: () => void) => {
      tick = callback;
      return timer;
    });
    const clearInterval = vi.fn();
    const sweeper = startChromeMcpSweeper(
      { resolved: resolved(), onWarn: vi.fn() },
      { runSweep, setInterval, clearInterval },
    );

    expect(setInterval).toHaveBeenCalledWith(expect.any(Function), CHROME_MCP_SWEEP_INTERVAL_MS);
    expect(unref).toHaveBeenCalledOnce();
    tick?.();
    tick?.();
    expect(runSweep).toHaveBeenCalledOnce();

    finishSweep?.({ reapedPids: [], releases: [] });
    await sweeper.stop();

    expect(clearInterval).toHaveBeenCalledWith(timer);
  });
});
