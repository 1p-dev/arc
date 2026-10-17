import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { EVENT_LOOP_CHECK_MS } from "./event-loop-monitor.js";
import {
  checkGovernor,
  getGovernorPosture,
  getResourceGovernorStatus,
  resetResourceGovernorForTests,
} from "./resource-governor.js";
import { PRESSURE_MARKER_FILENAME } from "./resource-monitor.js";
import {
  BOOT_HISTORY_FILENAME,
  blocksExplainLivenessKill,
  CLEAN_SHUTDOWN_FILENAME,
  clearSafeMode,
  currentLifetimeMs,
  evaluateBootSafeMode,
  getSafeModePostureFloor,
  getSafeModeStatus,
  isSafeModeActive,
  LIVENESS_KILL_BLOCK_MS,
  LIVENESS_KILL_SINGLE_BLOCK_MS,
  onSafeModeChange,
  resetSafeModeForTests,
  resolveSafeModeConfig,
  SHORT_LIFETIME_MS,
  type ShutdownLifetime,
  updateSafeModeConfig,
  writeCleanShutdownSentinelSync,
  setSafeModeUptimeForTests,
} from "./resource-safe-mode.js";
import { closeResourceStore, queryResourceEvents, setResourceDbPathForTests } from "./resource-store.js";

const GIB = 1024 ** 3;

let stateDir: string;

function markerPath(): string {
  return path.join(stateDir, "resource-monitor", PRESSURE_MARKER_FILENAME);
}

function writeMarker(state: string, atMs: number, overrides?: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(markerPath()), { recursive: true });
  fs.writeFileSync(
    markerPath(),
    JSON.stringify({
      v: 1,
      atMs,
      state,
      sampleIntervalMs: 10_000,
      cgroupMode: "v2",
      memory: {
        currentBytes: 3.8 * GIB,
        workingSetBytes: 3.7 * GIB,
        limitBytes: 4 * GIB,
        fraction: 0.93,
      },
      cpu: { percent: null, throttledPercent: null, cpuLimit: null },
      activity: { activeTasks: 0, queuedTasks: 0 },
      topProcesses: [],
      projectedMsToLimit: null,
      ...overrides,
    }),
  );
}

function writeSentinel(atMs: number): void {
  const file = path.join(stateDir, "resource-monitor", CLEAN_SHUTDOWN_FILENAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, atMs, reason: "test" }));
}

function cfg(safeMode?: Record<string, unknown>): PlayerOneConfig {
  return { resources: { safeMode } } as unknown as PlayerOneConfig;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "safe-mode-test-"));
});

afterEach(() => {
  resetSafeModeForTests();
  resetResourceGovernorForTests();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("resolveSafeModeConfig", () => {
  it("defaults to enabled with a 10 minute hold", () => {
    expect(resolveSafeModeConfig(undefined)).toEqual({ enabled: true, holdMinutes: 10 });
    expect(resolveSafeModeConfig(cfg({ enabled: false, holdMinutes: 30 }))).toEqual({
      enabled: false,
      holdMinutes: 30,
    });
  });
});

describe("boot classification", () => {
  it("enters safe mode on a fresh pressured marker with no sentinel", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(true);
    expect(status.cause).toBe("probable-oom");
    expect(status.locked).toBe(false);
    expect(status.expiresAtMs).toBe(now + 10 * 60_000);
    expect(isSafeModeActive(now)).toBe(true);
  });

  it("boots normally when a clean-shutdown sentinel exists, and consumes it", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    writeSentinel(now - 10_000);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "resource-monitor", CLEAN_SHUTDOWN_FILENAME))).toBe(false);
  });

  it("boots normally on a stale marker, a calm marker, or no marker", () => {
    const now = Date.now();
    expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);

    writeMarker("critical", now - 2 * 60 * 60 * 1000);
    expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);

    writeMarker("elevated", now - 30_000);
    expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);
  });

  it("uses a recent high-water mark when the final sample has recovered", () => {
    const now = Date.now();
    writeMarker("elevated", now - 10_000, {
      recentPressurePeak: { atMs: now - 30_000, state: "critical", fraction: 0.96 },
    });
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(true);
    expect(status.cause).toBe("probable-oom");
    expect(status.prevMarker?.recentPeak?.state).toBe("critical");
  });

  it("retains the responsible command and agent session from the marker", () => {
    const now = Date.now();
    writeMarker("critical", now - 10_000, {
      topProcesses: [
        {
          pid: 12,
          ppid: 11,
          name: "compiler-worker",
          rssBytes: 900 * 1024 ** 2,
          owner: {
            runId: "run-1",
            sessionKey: "agent:coder:main",
            command: "pnpm check",
          },
        },
      ],
    });
    expect(evaluateBootSafeMode({ nowMs: now, stateDir }).responsibleCommands).toEqual([
      {
        sessionKey: "agent:coder:main",
        command: "pnpm check",
        processName: "compiler-worker",
        rssBytes: 900 * 1024 ** 2,
      },
    ]);
  });

  it("never engages from a dev-fallback marker (no real cgroup)", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000, { cgroupMode: "none" });
    expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);
  });

  /**
   * #490. Two restarts were classified `unknown` while our samples read 0.493
   * and 0.268, because classification rested entirely on sampled fractions --
   * and the sampler is a main-loop timer that starves during exactly the climb
   * it must catch. The kernel's own counters survive the process that died.
   */
  describe("kernel counters (#490)", () => {
    it("attributes a restart from the kernel's kill counter, whatever the samples read", () => {
      const now = Date.now();
      // The incident's shape: a calm-looking last sample, and a kill the
      // kernel recorded regardless.
      writeMarker("ok", now - 30_000, {
        memory: {
          currentBytes: 2.02 * GIB,
          workingSetBytes: 2.0 * GIB,
          limitBytes: 4 * GIB,
          fraction: 0.493,
          oomKillCount: 1,
        },
      });

      expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(true);
    });

    it("does not attribute when the kernel recorded no kills and pressure stayed calm", () => {
      const now = Date.now();
      writeMarker("ok", now - 30_000, {
        memory: {
          currentBytes: 2.02 * GIB,
          workingSetBytes: 2.0 * GIB,
          limitBytes: 4 * GIB,
          fraction: 0.493,
          oomKillCount: 0,
        },
      });

      expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);
    });

    /**
     * Bare metal: in a cgroup, but `memory.max` reads "max" so there is no
     * denominator. The old gate asked only "are we in a cgroup" and would have
     * treated this as measurable. A fraction here would be invented.
     */
    it("does not invent pressure on a cgroup with no memory limit", () => {
      const now = Date.now();
      writeMarker("critical", now - 30_000, {
        memory: {
          currentBytes: 9 * GIB,
          workingSetBytes: 9 * GIB,
          limitBytes: null,
          fraction: null,
        },
      });

      expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(false);
    });

    it("names the missing counter when it cannot attribute at all", () => {
      const now = Date.now();
      // Neither signal: no kill count, and no limit to be a fraction of.
      writeMarker("ok", now - 30_000, {
        memory: {
          currentBytes: 9 * GIB,
          workingSetBytes: 9 * GIB,
          limitBytes: null,
          fraction: null,
        },
      });

      const status = evaluateBootSafeMode({ nowMs: now, stateDir });

      expect(status.active).toBe(false);
      // The assertion is NOT that it says "unknown" -- it is that it says WHICH
      // counter was missing. A reason someone can act on, not a shrug.
      expect(status.unknownReason).toContain("oom_kill");
      expect(status.unknownReason).toContain("memory.max");
    });

    it("names only the limit when the kill counter was readable", () => {
      const now = Date.now();
      writeMarker("ok", now - 30_000, {
        memory: {
          currentBytes: 9 * GIB,
          workingSetBytes: 9 * GIB,
          limitBytes: null,
          fraction: null,
          oomKillCount: 0,
        },
      });

      const status = evaluateBootSafeMode({ nowMs: now, stateDir });

      expect(status.unknownReason).toContain("no limit");
      expect(status.unknownReason).not.toContain("unreadable");
    });

    /**
     * #570. A calm fraction from a sampler that had stopped sampling is not
     * evidence of calm. Before this, a starved sampler and a quiet system
     * produced identical records.
     */
    it("says the sampler starved rather than reporting the low reading as calm", () => {
      const now = Date.now();
      writeMarker("ok", now - 30_000, {
        sampleIntervalMs: 10_000,
        observedIntervalMs: 94_000,
        memory: {
          currentBytes: 2.02 * GIB,
          workingSetBytes: 2.0 * GIB,
          limitBytes: 4 * GIB,
          fraction: 0.493,
          oomKillCount: 0,
        },
      });

      const status = evaluateBootSafeMode({ nowMs: now, stateDir });

      expect(status.unknownReason).toContain("starved");
      expect(status.unknownReason).toContain("94s");
      expect(status.unknownReason).toContain("10s");
    });

    it("does not cry starvation over one late tick", () => {
      const now = Date.now();
      writeMarker("ok", now - 30_000, {
        sampleIntervalMs: 10_000,
        // Late, but within ordinary scheduling jitter.
        observedIntervalMs: 14_000,
        memory: {
          currentBytes: 2.02 * GIB,
          workingSetBytes: 2.0 * GIB,
          limitBytes: 4 * GIB,
          fraction: 0.493,
          oomKillCount: 0,
        },
      });

      const status = evaluateBootSafeMode({ nowMs: now, stateDir });

      expect(status.unknownReason).not.toContain("starved");
    });

    it("still attributes on a limitless cgroup when the kernel reports a kill", () => {
      const now = Date.now();
      // The counter needs no denominator, so bare metal is not blind -- it is
      // blind only to fractions.
      writeMarker("ok", now - 30_000, {
        memory: {
          currentBytes: 9 * GIB,
          workingSetBytes: 9 * GIB,
          limitBytes: null,
          fraction: null,
          oomKillCount: 2,
        },
      });

      expect(evaluateBootSafeMode({ nowMs: now, stateDir }).active).toBe(true);
    });
  });

  it("ignores a stale sentinel that a fresh pressured marker post-dates", () => {
    const now = Date.now();
    // Sentinel from a clean stop 30 minutes ago; the process demonstrably
    // ran again (marker 30s old at high) and then died without consuming it
    // (e.g. an earlier unlink failure) — the death is NOT clean.
    writeSentinel(now - 30 * 60_000);
    writeMarker("critical", now - 30_000);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(true);
    expect(status.cause).toBe("probable-oom");
  });

  it("boots normally on corrupt evidence files", () => {
    const now = Date.now();
    fs.mkdirSync(path.dirname(markerPath()), { recursive: true });
    fs.writeFileSync(markerPath(), "{not json");
    fs.writeFileSync(path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME), "garbage");
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(false);
  });

  it("respects the kill switch", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    const status = evaluateBootSafeMode({
      cfg: cfg({ enabled: false }),
      nowMs: now,
      stateDir,
    });
    expect(status.active).toBe(false);
  });
});

describe("hold expiry and release", () => {
  it("self-releases after holdMinutes and notifies subscribers", () => {
    const now = Date.now();
    writeMarker("high", now - 30_000);
    evaluateBootSafeMode({ cfg: cfg({ holdMinutes: 5 }), nowMs: now, stateDir });
    expect(isSafeModeActive(now)).toBe(true);

    const seen: boolean[] = [];
    const unsubscribe = onSafeModeChange((status) => seen.push(status.active));
    expect(isSafeModeActive(now + 5 * 60_000 + 1)).toBe(false);
    expect(seen).toEqual([false]);
    expect(getSafeModeStatus().active).toBe(false);
    unsubscribe();
  });

  it("clearSafeMode releases and reports", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(clearSafeMode({ by: "test" })).toEqual({ cleared: true });
    expect(isSafeModeActive(now)).toBe(false);
    expect(clearSafeMode({ by: "test" })).toEqual({ cleared: false });
  });

  it("the config kill switch releases an active hold via hot reload", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(isSafeModeActive(now)).toBe(true);
    updateSafeModeConfig(cfg({ enabled: false }));
    expect(isSafeModeActive(now)).toBe(false);
  });
});

describe("repeat breaker", () => {
  it("locks after three probable-OOM boots within the window and persists the lock", () => {
    const base = Date.now();
    for (const [index, offset] of [40 * 60_000, 20 * 60_000, 0].entries()) {
      const bootAt = base - offset;
      writeMarker("critical", bootAt - 30_000);
      const status = evaluateBootSafeMode({ nowMs: bootAt, stateDir });
      if (index < 2) {
        expect(status.locked).toBe(false);
      } else {
        expect(status.locked).toBe(true);
        expect(status.cause).toBe("breaker-locked");
        expect(status.expiresAtMs).toBeNull();
      }
    }
    // The lock persists into the next boot even with a clean sentinel.
    resetSafeModeForTests();
    writeSentinel(base + 1_000);
    writeMarker("ok", base + 1_000);
    const next = evaluateBootSafeMode({ nowMs: base + 5_000, stateDir });
    expect(next.locked).toBe(true);
    expect(next.active).toBe(true);

    // Operator clear releases AND unlocks durably.
    clearSafeMode({ by: "operator" });
    resetSafeModeForTests();
    writeSentinel(base + 10_000);
    const after = evaluateBootSafeMode({ nowMs: base + 20_000, stateDir });
    expect(after.locked).toBe(false);
    expect(after.active).toBe(false);
  });
});

describe("breaker counting hygiene", () => {
  it("ignores future-dated boot entries (clock skew must not pre-arm the lock)", () => {
    const now = Date.now();
    fs.mkdirSync(path.join(stateDir, "resource-monitor"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME),
      JSON.stringify({
        v: 1,
        boots: [
          { bootId: "f1", atMs: now + 10 * 60_000, probableOom: true, safeMode: true },
          { bootId: "f2", atMs: now + 20 * 60_000, probableOom: true, safeMode: true },
        ],
        lock: null,
      }),
    );
    writeMarker("critical", now - 30_000);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    // Only the current boot counts; no lock.
    expect(status.probableOomBootsInWindow).toBe(1);
    expect(status.locked).toBe(false);
  });

  it("interleaved clean restarts do not evict in-window OOM entries", () => {
    const base = Date.now();
    // Two probable-OOM boots, then a burst of clean restarts, then a third
    // OOM boot inside the hour: the breaker must still trip.
    for (const offset of [40 * 60_000, 30 * 60_000]) {
      writeMarker("critical", base - offset - 30_000);
      evaluateBootSafeMode({ nowMs: base - offset, stateDir });
      resetSafeModeForTests();
    }
    for (let i = 0; i < 12; i++) {
      writeSentinel(base - 20 * 60_000 + i * 60_000);
      writeMarker("ok", base - 20 * 60_000 + i * 60_000);
      evaluateBootSafeMode({ nowMs: base - 20 * 60_000 + i * 60_000 + 1, stateDir });
      resetSafeModeForTests();
    }
    writeMarker("critical", base - 30_000);
    const status = evaluateBootSafeMode({ nowMs: base, stateDir });
    expect(status.probableOomBootsInWindow).toBe(3);
    expect(status.locked).toBe(true);
    clearSafeMode({ by: "test" });
  });
});

describe("governor floor integration", () => {
  it("forces an enforced halt regardless of governor config", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    evaluateBootSafeMode({ nowMs: now, stateDir });

    // Governor never started, no snapshot: without the floor this would
    // fail open to normal.
    expect(getSafeModePostureFloor()).toBe("halt");
    expect(getGovernorPosture().posture).toBe("halt");

    const decision = checkGovernor("subagent-spawn");
    expect(decision.allow).toBe(false);
    expect(decision.mode).toBe("enforce");
    expect(decision.reason).toContain("safe mode");

    const status = getResourceGovernorStatus();
    expect(status.enabled).toBe(true);
    expect(status.mode).toBe("enforce");
    expect(status.posture).toBe("halt");
  });

  it("keeps the resource-guard exemption under the floor", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(checkGovernor("subagent-spawn", { idempotencyKey: "resource-pressure-guard-x" }).allow).toBe(true);
  });
});

/**
 * #64. A Kubernetes liveness kill is a SIGTERM, which the run loop handles as a
 * deliberate stop and records with a clean-shutdown sentinel, so the
 * 2026-10-14 restart loop (a workspace walk blocking the loop for 7 to 14 s
 * after readiness, about 360 restarts) read as clean stops. The sentinel now
 * carries the lifetime, and the next boot classifies a short one that ended
 * after a long block as a probable liveness kill. Recorded and logged only.
 */
const livenessKillLifetime: ShutdownLifetime = {
  uptimeMs: 182_000,
  kubernetes: true,
  readinessPublished: true,
  readyForMs: 157_000,
  worstRecentBlockMs: 13_950,
  worstRecentBlockAgoMs: 4_000,
  longBlocksAfterReadyMs: [12_400, 11_100, 13_950],
  openLateSteps: ["workspace-watch:initial-scan"],
};

function sentinelPath(): string {
  return path.join(stateDir, "resource-monitor", CLEAN_SHUTDOWN_FILENAME);
}

function writeStopSentinel(atMs: number, reason: string, lifetime?: unknown): void {
  fs.mkdirSync(path.dirname(sentinelPath()), { recursive: true });
  fs.writeFileSync(sentinelPath(), JSON.stringify({ v: 1, atMs, reason, ...(lifetime ? { lifetime } : {}) }));
}

function lastBootEntry(): Record<string, unknown> {
  const history = JSON.parse(fs.readFileSync(path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME), "utf8"));
  return history.boots.at(-1);
}

function lastBootClassified(): Record<string, unknown> | null {
  const events = queryResourceEvents({ fromMs: 0, toMs: Number.MAX_SAFE_INTEGER }).filter(
    (e) => e.kind === "boot-classified",
  );
  return events.at(-1)?.detail ?? null;
}

describe("clean-shutdown sentinel writer", () => {
  it("writes and is readable by the next evaluation", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    writeCleanShutdownSentinelSync("test-stop", stateDir);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(false);
  });

  it("carries the stop's lifetime, and the close handler's later write keeps it (#64)", () => {
    writeCleanShutdownSentinelSync("stop:SIGTERM", stateDir, livenessKillLifetime);
    // The close handler's belt-and-braces leg, which runs after the request.
    writeCleanShutdownSentinelSync("gateway-close", stateDir);

    const written = JSON.parse(fs.readFileSync(sentinelPath(), "utf8"));
    expect(written).toMatchObject({ v: 1, reason: "stop:SIGTERM", lifetime: livenessKillLifetime });
    expect(typeof written.atMs).toBe("number");
  });

  it("starts each lifetime without the last one's stop", () => {
    writeCleanShutdownSentinelSync("stop:SIGTERM", stateDir, livenessKillLifetime);
    evaluateBootSafeMode({ stateDir, livenessLogger: { error: vi.fn() } });

    writeCleanShutdownSentinelSync("gateway-close", stateDir);
    const written = JSON.parse(fs.readFileSync(sentinelPath(), "utf8"));
    expect(written.reason).toBe("gateway-close");
    expect(written.lifetime).toBeUndefined();
  });
});

describe("restart cause (#64)", () => {
  beforeEach(() => {
    // A fresh in-memory event store per case.
    setResourceDbPathForTests(null);
  });

  afterEach(() => {
    closeResourceStore();
  });

  function evaluateAt(nowMs: number) {
    const livenessLogger = { error: vi.fn() };
    const status = evaluateBootSafeMode({ nowMs, stateDir, livenessLogger });
    return { status, livenessLogger };
  }

  it("classifies a short-lived SIGTERM in a pod after long blocks past readiness as a probable liveness kill", () => {
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", livenessKillLifetime);

    const { status, livenessLogger } = evaluateAt(now);

    // Recorded, not acted on: safe mode is for memory, and there is no breaker.
    expect(status.active).toBe(false);
    expect(lastBootEntry()).toMatchObject({
      cause: "probable-liveness-kill",
      shortLived: true,
      prevStop: { reason: "stop:SIGTERM", ...livenessKillLifetime },
    });
    expect(lastBootClassified()).toMatchObject({
      cause: "probable-liveness-kill",
      attributedBy: "sigterm-after-block",
      shortLifetimesInWindow: 1,
      prevStop: {
        kubernetes: true,
        longBlocksAfterReadyMs: [12_400, 11_100, 13_950],
        openLateSteps: ["workspace-watch:initial-scan"],
      },
    });
    expect(livenessLogger.error).toHaveBeenCalledTimes(1);
    const line = String(livenessLogger.error.mock.calls[0]?.[0]);
    expect(line).toContain(
      "probable liveness kill: the event loop was blocked for 10s or more 3 time(s) after readiness " +
        "(longest 13950ms) with workspace-watch:initial-scan open",
    );
    expect(line).toContain(
      "the previous lifetime got SIGTERM 182s after it started and 157s after readiness, 4s after the worst block",
    );
    expect(line).toContain("1 short lifetime(s) in the last 60 minutes");
  });

  it("keeps a SIGTERM after a long uptime clean, even after a long block", () => {
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", {
      ...livenessKillLifetime,
      uptimeMs: SHORT_LIFETIME_MS,
      openLateSteps: [],
    });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean", shortLived: false });
    expect(lastBootClassified()).toMatchObject({ cause: "clean", attributedBy: null, shortLifetimesInWindow: 0 });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("keeps a short-lived SIGTERM without a long block clean, and counts the short lifetime", () => {
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", {
      ...livenessKillLifetime,
      uptimeMs: 120_000,
      worstRecentBlockMs: 9_000,
      longBlocksAfterReadyMs: [],
    });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean", shortLived: true });
    expect(lastBootClassified()).toMatchObject({ cause: "clean", shortLifetimesInWindow: 1 });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("keeps a SIGTERM off Kubernetes clean, however short the life and long the blocks", () => {
    // On bare metal nothing sends a liveness SIGTERM: the systemd watchdog
    // sends SIGKILL and leaves its own marker, and a compose healthcheck only
    // marks the container unhealthy. A SIGTERM there is an operator or tooling,
    // such as `systemctl --user restart` on a boot that looked hung.
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", {
      ...livenessKillLifetime,
      kubernetes: false,
      uptimeMs: 80_000,
      worstRecentBlockMs: 12_000,
      longBlocksAfterReadyMs: [12_000, 12_000, 12_000],
    });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean", shortLived: true, prevStop: { kubernetes: false } });
    expect(lastBootClassified()).toMatchObject({ cause: "clean", attributedBy: null });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("keeps a SIGTERM before readiness clean: the liveness probe had not started", () => {
    // Kubernetes starts the liveness probe only once the startup probe has had
    // `/health` answer ready, so a roll or a pod delete during a slow boot's
    // long pre-ready block is a deploy, not a kill.
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", {
      ...livenessKillLifetime,
      uptimeMs: 45_000,
      readinessPublished: false,
      readyForMs: null,
      worstRecentBlockMs: 13_000,
      longBlocksAfterReadyMs: [13_000, 12_500],
    });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean", shortLived: true });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("keeps a single long block after readiness clean: one block explains one failed probe at most", () => {
    const now = Date.now();
    writeMarker("ok", now - 6_000);
    writeStopSentinel(now - 5_000, "stop:SIGTERM", {
      ...livenessKillLifetime,
      worstRecentBlockMs: 12_000,
      longBlocksAfterReadyMs: [12_000],
    });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean", shortLived: true });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("needs two long blocks, or one long enough to fail all three probes alone", () => {
    expect(blocksExplainLivenessKill([]), "none").toBe(false);
    expect(blocksExplainLivenessKill([12_000]), "one").toBe(false);
    expect(blocksExplainLivenessKill([12_000, 11_000]), "two").toBe(true);
    expect(blocksExplainLivenessKill([LIVENESS_KILL_SINGLE_BLOCK_MS - 1_000]), "one of 69 s").toBe(false);
    expect(blocksExplainLivenessKill([LIVENESS_KILL_SINGLE_BLOCK_MS]), "one of 70 s").toBe(true);
    expect(blocksExplainLivenessKill([Number.NaN, 12_000]), "a damaged entry counts for nothing").toBe(false);
  });

  it("allows for the lag monitor reading a block short by one check interval", () => {
    // A block just long enough to fail a 10 s probe can be recorded at 9.8 s.
    const margin = EVENT_LOOP_CHECK_MS;
    expect(blocksExplainLivenessKill([LIVENESS_KILL_BLOCK_MS - margin, 9_800])).toBe(true);
    expect(blocksExplainLivenessKill([LIVENESS_KILL_BLOCK_MS - margin - 1, 12_000])).toBe(false);
    expect(blocksExplainLivenessKill([LIVENESS_KILL_SINGLE_BLOCK_MS - margin])).toBe(true);
    expect(blocksExplainLivenessKill([LIVENESS_KILL_SINGLE_BLOCK_MS - margin - 1])).toBe(false);
  });

  it("measures a lifetime from its own gateway start, so an in-process restart begins a new one", () => {
    // On Kubernetes every SIGUSR1 restart is in process, so a gateway killed
    // three minutes after one must not read as half an hour old.
    setSafeModeUptimeForTests(5_000);
    evaluateBootSafeMode({ stateDir, livenessLogger: { error: vi.fn() } });
    expect(currentLifetimeMs(), "the first start runs from the process's own start").toBe(5_000);

    setSafeModeUptimeForTests(30 * 60_000);
    evaluateBootSafeMode({ stateDir, livenessLogger: { error: vi.fn() } });
    setSafeModeUptimeForTests(33 * 60_000);
    expect(currentLifetimeMs()).toBe(3 * 60_000);
  });

  it("never calls a SIGINT or an in-process restart a liveness kill", () => {
    const now = Date.now();
    writeStopSentinel(now - 5_000, "restart:SIGUSR1", livenessKillLifetime);
    evaluateAt(now);
    expect(lastBootEntry()).toMatchObject({ cause: "clean" });

    writeStopSentinel(now + 5_000, "stop:SIGINT", livenessKillLifetime);
    evaluateAt(now + 10_000);
    expect(lastBootEntry()).toMatchObject({ cause: "clean" });
  });

  it("does not take a crash for a liveness kill, and bounds its lifetime by the boot before", () => {
    const first = Date.now() - 10 * 60_000;
    writeMarker("ok", first - 1_000);
    writeStopSentinel(first - 1_000, "stop:SIGTERM", livenessKillLifetime);
    evaluateAt(first);

    // Two minutes later, no sentinel: the process died without stopping.
    writeMarker("ok", first + 110_000);
    const { status, livenessLogger } = evaluateAt(first + 120_000);
    expect(status.active).toBe(false);
    expect(lastBootEntry()).toMatchObject({ cause: "unknown", shortLived: true });
    expect(lastBootEntry().prevStop).toBeUndefined();
    expect(lastBootClassified()).toMatchObject({ cause: "unknown", shortLifetimesInWindow: 2 });
    expect(livenessLogger.error).not.toHaveBeenCalled();

    // And a crash under memory pressure stays a probable OOM.
    writeMarker("critical", first + 230_000);
    expect(evaluateAt(first + 240_000).status.cause).toBe("probable-oom");
    expect(lastBootEntry()).toMatchObject({ cause: "probable-oom", shortLived: true });
  });

  it("counts the short lifetimes of a restart loop and names the count", () => {
    const base = Date.now() - 30 * 60_000;
    let last: ReturnType<typeof evaluateAt> | null = null;
    for (let i = 0; i < 4; i++) {
      const bootAt = base + i * 180_000;
      writeMarker("ok", bootAt - 2_000);
      writeStopSentinel(bootAt - 1_000, "stop:SIGTERM", livenessKillLifetime);
      last = evaluateAt(bootAt);
      resetSafeModeForTests();
    }
    expect(lastBootClassified()).toMatchObject({ cause: "probable-liveness-kill", shortLifetimesInWindow: 4 });
    expect(String(last?.livenessLogger.error.mock.calls[0]?.[0])).toContain("4 short lifetime(s)");
  });

  it("classifies an old sentinel without the new fields as before", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    writeStopSentinel(now - 10_000, "stop:SIGTERM");

    const { status, livenessLogger } = evaluateAt(now);

    expect(status.active).toBe(false);
    expect(status.cause).toBeNull();
    expect(lastBootEntry()).toMatchObject({ cause: "clean", probableOom: false });
    expect(lastBootEntry().prevStop).toBeUndefined();
    expect(lastBootClassified()).toMatchObject({ cause: "clean" });
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("reads a damaged lifetime as no lifetime: still a clean stop", () => {
    const now = Date.now();
    writeStopSentinel(now - 10_000, "stop:SIGTERM", { uptimeMs: "soon", worstRecentBlockMs: 20_000 });

    const { livenessLogger } = evaluateAt(now);

    expect(lastBootEntry()).toMatchObject({ cause: "clean" });
    expect(lastBootEntry().prevStop).toBeUndefined();
    expect(livenessLogger.error).not.toHaveBeenCalled();
  });

  it("classifies the stop the run loop records through the writer", () => {
    writeCleanShutdownSentinelSync("stop:SIGTERM", stateDir, livenessKillLifetime);
    writeCleanShutdownSentinelSync("gateway-close", stateDir);

    const { livenessLogger } = evaluateAt(Date.now());

    expect(lastBootEntry()).toMatchObject({ cause: "probable-liveness-kill" });
    expect(livenessLogger.error).toHaveBeenCalledTimes(1);
  });
});

describe("breaker-lock amnesty", () => {
  function lockViaThreeOomBoots(base: number): void {
    for (const offset of [40 * 60_000, 20 * 60_000, 0]) {
      const bootAt = base - offset;
      writeMarker("critical", bootAt - 30_000);
      evaluateBootSafeMode({ nowMs: bootAt, stateDir });
      resetSafeModeForTests();
    }
    // Re-enter the locked state the way a real later boot does.
    writeSentinel(base + 1_000);
    writeMarker("ok", base + 1_000);
    const status = evaluateBootSafeMode({ nowMs: base + 5_000, stateDir });
    expect(status.locked).toBe(true);
  }

  it("releases the lock after sustained healthy runtime, persistently", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(61 * 60_000);
    const checkAt = base + 61 * 60_000;
    writeMarker("ok", checkAt - 30_000);

    expect(isSafeModeActive(checkAt)).toBe(false);
    expect(getSafeModeStatus(checkAt).locked).toBe(false);
    // Persisted like an operator clear: the next boot starts unlocked.
    const history = JSON.parse(fs.readFileSync(path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME), "utf8"));
    expect(history.lock).toBeNull();
  });

  it("holds the lock while the process is young, however calm memory is", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(10 * 60_000);
    writeMarker("ok", base + 60_000);

    expect(isSafeModeActive(base + 61 * 60_000)).toBe(true);
  });

  it("holds the lock when the marker is stale or pressured -- fail closed", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(61 * 60_000);

    // Stale marker: sampler wedged; unknown is not healthy.
    const staleAt = base + 61 * 60_000;
    writeMarker("ok", staleAt - 30 * 60_000);
    expect(isSafeModeActive(staleAt)).toBe(true);

    // Fresh but pressured marker, a minute later (rate limit honoured).
    const pressuredAt = staleAt + 2 * 60_000;
    writeMarker("high", pressuredAt - 30_000);
    expect(isSafeModeActive(pressuredAt)).toBe(true);
  });

  it("rate-limits the amnesty check to one marker read per minute", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(61 * 60_000);

    // First check sees a pressured marker: held, and the interval is consumed.
    const firstAt = base + 61 * 60_000;
    writeMarker("high", firstAt - 30_000);
    expect(isSafeModeActive(firstAt)).toBe(true);

    // The marker turns calm 20s later, but the rate limit must hold the lock:
    // releasing on a sub-minute flicker would defeat the sustained-health test.
    const flickerAt = firstAt + 20_000;
    writeMarker("ok", flickerAt - 5_000);
    expect(isSafeModeActive(flickerAt)).toBe(true);

    // Past the interval the same calm marker releases.
    const settledAt = firstAt + 61_000;
    writeMarker("ok", settledAt - 5_000);
    expect(isSafeModeActive(settledAt)).toBe(false);
  });

  it("still releases in-memory when boot-history is unreadable at amnesty time", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(61 * 60_000);
    fs.writeFileSync(path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME), "garbage");
    const checkAt = base + 61 * 60_000;
    writeMarker("ok", checkAt - 30_000);

    // The hold itself must lift (fail open, matching clearSafeMode's contract);
    // the unreadable file only costs the persistence of the release.
    expect(isSafeModeActive(checkAt)).toBe(false);
  });

  it("holds the lock when a recent pressure peak lingers on a calm marker", () => {
    const base = Date.now();
    lockViaThreeOomBoots(base);
    setSafeModeUptimeForTests(61 * 60_000);
    const checkAt = base + 61 * 60_000;
    writeMarker("ok", checkAt - 30_000, {
      recentPressurePeak: { atMs: checkAt - 10 * 60_000, state: "critical", fraction: 0.97 },
    });

    expect(isSafeModeActive(checkAt)).toBe(true);
  });
});
