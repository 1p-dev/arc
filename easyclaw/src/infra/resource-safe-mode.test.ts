import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  checkGovernor,
  getGovernorPosture,
  getResourceGovernorStatus,
  resetResourceGovernorForTests,
} from "./resource-governor.js";
import { PRESSURE_MARKER_FILENAME } from "./resource-monitor.js";
import {
  BOOT_HISTORY_FILENAME,
  CLEAN_SHUTDOWN_FILENAME,
  clearSafeMode,
  evaluateBootSafeMode,
  getSafeModePostureFloor,
  getSafeModeStatus,
  isSafeModeActive,
  onSafeModeChange,
  resetSafeModeForTests,
  resolveSafeModeConfig,
  updateSafeModeConfig,
  writeCleanShutdownSentinelSync,
  setSafeModeUptimeForTests,
} from "./resource-safe-mode.js";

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

function cfg(safeMode?: Record<string, unknown>): OpenClawConfig {
  return { resources: { safeMode } } as unknown as OpenClawConfig;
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
    expect(fs.existsSync(path.join(stateDir, "resource-monitor", CLEAN_SHUTDOWN_FILENAME))).toBe(
      false,
    );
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
    expect(
      checkGovernor("subagent-spawn", { idempotencyKey: "resource-pressure-guard-x" }).allow,
    ).toBe(true);
  });
});

describe("clean-shutdown sentinel writer", () => {
  it("writes and is readable by the next evaluation", () => {
    const now = Date.now();
    writeMarker("critical", now - 30_000);
    writeCleanShutdownSentinelSync("test-stop", stateDir);
    const status = evaluateBootSafeMode({ nowMs: now, stateDir });
    expect(status.active).toBe(false);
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
    const history = JSON.parse(
      fs.readFileSync(path.join(stateDir, "resource-monitor", BOOT_HISTORY_FILENAME), "utf8"),
    );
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
