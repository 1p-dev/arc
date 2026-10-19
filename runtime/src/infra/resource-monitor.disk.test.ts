import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireTurnSlot,
  getTurnBudgetSnapshot,
  resetTurnBudgetForTests,
} from "../process/turn-budget.js";
import type { CgroupReader } from "./resource-cgroup.js";
import { clearDiskTestOverride, setDiskTestOverride } from "./resource-disk-test-override.js";
import type { DiskUsageEntry, StatfsFn } from "./resource-disk.js";
import {
  getDiskSafeguardStatus,
  getResourceMonitorSnapshot,
  onDiskSafeguardChange,
  onResourceDiskAlert,
  requestResourceDiskRefresh,
  resetResourceMonitorForTests,
  startResourceMonitor,
  type DiskSafeguardChangeEvent,
  type ResourceDiskAlertEvent,
  type ResourceMonitor,
} from "./resource-monitor.js";
import { setResourceDbPathForTests } from "./resource-store.js";

// Integration tests for the disk leg of the monitor tick (#138 Phase 5):
// injected statfs/self-help/attribution, real first tick (fires immediately
// on start), no timer advancement needed.

const HALF_GIB = 512 * 1024 ** 2;
const GIB = 1024 ** 3;

function fakeReader(): CgroupReader {
  return {
    cgroupMode: "none",
    readMemory: () => ({
      currentBytes: HALF_GIB,
      workingSetBytes: HALF_GIB,
      limitBytes: 4 * GIB,
      anonBytes: null,
      fileBytes: null,
    }),
    readMemoryPressure: () => null,
    readMemoryEnvelope: () => ({
      nodeTotalBytes: null,
      nodeAvailableBytes: null,
      requestBytes: null,
    }),
    readCpu: () => null,
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

const tempDirs: string[] = [];
let running: ResourceMonitor | null = null;

async function makeMarkerPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "disk-monitor-"));
  tempDirs.push(dir);
  return path.join(dir, "last-pressure.json");
}

/** Default targets point at the real state dir, which need not exist on a
 *  dev box — every monitor test injects a temp-dir target instead. */
async function makeDiskTargets(): Promise<() => Array<{ path: string; label: string }>> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "disk-target-"));
  tempDirs.push(dir);
  return () => [{ path: dir, label: "state" }];
}

afterEach(async () => {
  running?.stop();
  running = null;
  resetResourceMonitorForTests();
  setResourceDbPathForTests(null);
  // Windows: teardown can race the monitor's fire-and-forget marker write; let
  // fs.rm retry natively on the transient ENOTEMPTY/EBUSY instead of throwing.
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })),
  );
});

function statfsAt(fraction: number): StatfsFn {
  return async () => ({ totalBytes: 100 * GIB, freeBytes: Math.round((1 - fraction) * 100 * GIB) });
}

const noAttribution = async (): Promise<DiskUsageEntry[]> => [];

describe("resource monitor disk sampling", () => {
  it("carries the disk section on the snapshot and the marker", async () => {
    const markerPath = await makeMarkerPath();
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath,
      diskTargets: await makeDiskTargets(),
      statfs: statfsAt(0.5),
      diskSelfHelp: async () => {
        throw new Error("must not run at ok");
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk).toBeTruthy();
    });
    const disk = getResourceMonitorSnapshot()?.disk;
    expect(disk?.state).toBe("ok");
    expect(disk?.fraction).toBeCloseTo(0.5);
    expect(disk?.mounts.length).toBeGreaterThanOrEqual(1);
    expect(disk?.mounts[0]?.label).toBe("state");
    await vi.waitFor(async () => {
      const marker = JSON.parse(await fs.readFile(markerPath, "utf-8")) as {
        v: number;
        disk?: { state: string };
      };
      expect(marker.v).toBe(1);
      expect(marker.disk?.state).toBe("ok");
    });
  });

  it("runs self-help BEFORE alerting and stays quiet when the pass recovers space", async () => {
    const calls: string[] = [];
    let sampled = 0;
    const statfs: StatfsFn = async () => {
      sampled += 1;
      calls.push(`statfs:${sampled}`);
      // First reading lands at high (0.92); after self-help the remeasure
      // reads back at ok (0.5).
      const fraction = sampled === 1 ? 0.92 : 0.5;
      return { totalBytes: 100 * GIB, freeBytes: Math.round((1 - fraction) * 100 * GIB) };
    };
    const alerts: ResourceDiskAlertEvent[] = [];
    const unsub = onResourceDiskAlert((event) => alerts.push(event));
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs,
      diskSelfHelp: async ({ nowMs }) => {
        calls.push("self-help");
        return {
          ranAtMs: nowMs,
          historyPruned: 3,
          cronLogsPruned: 1,
          sessionsWalCheckpointed: true,
          npxTreesPruned: 0,
          npxBytesReclaimed: 0,
          errors: [],
        };
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk).toBeTruthy();
    });
    unsub();
    // Self-help ran between the two statfs reads, and the recovered reading
    // meant no state change and no alert.
    expect(calls).toEqual(["statfs:1", "self-help", "statfs:2"]);
    const disk = getResourceMonitorSnapshot()?.disk;
    expect(disk?.state).toBe("ok");
    expect(disk?.selfHelpAtMs).toBeTruthy();
    expect(alerts).toHaveLength(0);
  });

  it("runs self-help and attribution at high without alerting below critical", async () => {
    const alerts: ResourceDiskAlertEvent[] = [];
    const unsub = onResourceDiskAlert((event) => alerts.push(event));
    let selfHelpRan = false;
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: statfsAt(0.92),
      diskSelfHelp: async ({ nowMs }) => {
        selfHelpRan = true;
        return {
          ranAtMs: nowMs,
          historyPruned: 0,
          cronLogsPruned: 0,
          sessionsWalCheckpointed: false,
          npxTreesPruned: 0,
          npxBytesReclaimed: 0,
          errors: [],
        };
      },
      diskAttribution: async () => [
        { label: "media", path: "/state/media", bytes: 42 * GIB, truncated: false },
      ],
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk?.state).toBe("high");
    });
    unsub();
    expect(selfHelpRan).toBe(true);
    expect(alerts).toHaveLength(0);
    expect(getResourceMonitorSnapshot()?.disk?.attribution?.[0]?.label).toBe("media");
    // Memory is healthy: the disk episode must not touch the memory state.
    expect(getResourceMonitorSnapshot()?.state).toBe("ok");
  });

  it("prunes npx install trees on a healthy disk, and only once a day", async () => {
    // Pressure-gating alone would leave a tenant parked at 90% full holding
    // superseded package trees, so the prune has to run at ok too (#415).
    const pruneCalls: number[] = [];
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 2, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: statfsAt(0.5),
      diskSelfHelp: async () => {
        throw new Error("must not run at ok");
      },
      npxPrune: async ({ nowMs }) => {
        pruneCalls.push(nowMs);
        return {
          npxDir: "/state/tools/npm-cache/_npx",
          scanned: 2,
          removed: [],
          bytesReclaimed: 0,
          errors: [],
        };
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(pruneCalls).toHaveLength(1);
    });
    // Later ticks in the same day must not re-run it.
    void requestResourceDiskRefresh();
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk).toBeTruthy();
    });
    expect(pruneCalls).toHaveLength(1);
  });

  it("keeps ticking when the npx prune throws", async () => {
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: statfsAt(0.5),
      npxPrune: async () => {
        throw new Error("cache dir vanished");
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk?.state).toBe("ok");
    });
    expect(getResourceMonitorSnapshot()?.state).toBe("ok");
  });

  it("keeps the episode alive when mounts become unreadable at critical: no false recovery", async () => {
    let sampled = 0;
    const statfs: StatfsFn = async () => {
      sampled += 1;
      if (sampled > 1) {
        throw new Error("mount went away");
      }
      return { totalBytes: 100 * GIB, freeBytes: 4 * GIB }; // 96% -> critical
    };
    const alerts: ResourceDiskAlertEvent[] = [];
    const unsub = onResourceDiskAlert((event) => alerts.push(event));
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 2, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs,
      diskSelfHelp: async ({ nowMs }) => ({
        ranAtMs: nowMs,
        historyPruned: 0,
        cronLogsPruned: 0,
        sessionsWalCheckpointed: false,
        npxTreesPruned: 0,
        npxBytesReclaimed: 0,
        errors: [],
      }),
      diskAttribution: noAttribution,
    });
    // First tick: critical, alert fires, disk section present.
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk?.state).toBe("critical");
    });
    const alertsAtCritical = alerts.length;
    expect(alertsAtCritical).toBe(1);
    expect(alerts[0]?.action).toMatchObject({ kind: "open-chat", level: "critical" });
    // Second tick samples again and every statfs now fails: the section is
    // dropped (unknown), but there must be NO ok-transition and NO recovered
    // alert — the episode survives the outage.
    await vi.waitFor(
      () => {
        expect(sampled).toBeGreaterThan(1);
        expect(getResourceMonitorSnapshot()?.disk).toBeUndefined();
      },
      { timeout: 10_000 },
    );
    unsub();
    expect(alerts.length).toBe(alertsAtCritical);
    expect(alerts.every((a) => a.action.kind !== "recovered")).toBe(true);
  });

  it("treats a failing statfs as unknown: no disk section, no alert, memory unaffected", async () => {
    const alerts: ResourceDiskAlertEvent[] = [];
    const unsub = onResourceDiskAlert((event) => alerts.push(event));
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => {
        throw new Error("statfs exploded");
      },
      diskSelfHelp: async () => {
        throw new Error("must not run");
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()).toBeTruthy();
    });
    unsub();
    const snapshot = getResourceMonitorSnapshot();
    expect(snapshot?.disk).toBeUndefined();
    expect(snapshot?.state).toBe("ok");
    expect(alerts).toHaveLength(0);
  });

  it("gives up on a hung statfs at the sample deadline and reports the disk as unknown", async () => {
    vi.useFakeTimers();
    try {
      running = startResourceMonitor({
        cfg: {} as never,
        reader: fakeReader(),
        markerPath: await makeMarkerPath(),
        diskTargets: await makeDiskTargets(),
        // statfs never answers: the mount is wedged.
        statfs: () => new Promise(() => {}),
        diskSelfHelp: async () => {
          throw new Error("must not run");
        },
        diskAttribution: noAttribution,
      });
      // The refresh waits out the boot sample, then takes one of its own; each
      // statfs hangs, and each sample is given up on at its 30 s deadline.
      const refresh = requestResourceDiskRefresh();
      await vi.advanceTimersByTimeAsync(61_000);

      await expect(refresh).resolves.toBeNull();
      expect(getResourceMonitorSnapshot()?.disk).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips disk sampling entirely when resources.disk.enabled is false", async () => {
    let statfsCalls = 0;
    running = startResourceMonitor({
      cfg: { resources: { disk: { enabled: false } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => {
        statfsCalls += 1;
        return { totalBytes: 100 * GIB, freeBytes: 50 * GIB };
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()).toBeTruthy();
    });
    expect(statfsCalls).toBe(0);
    expect(getResourceMonitorSnapshot()?.disk).toBeUndefined();
  });

  it("latches at one percent free and clears after two explicit fresh recovery samples", async () => {
    let freePercent = 0.5;
    const changes: DiskSafeguardChangeEvent[] = [];
    const unsubscribe = onDiskSafeguardChange((event) => changes.push(event));
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 300, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => ({
        totalBytes: 100 * GIB,
        freeBytes: freePercent * GIB,
      }),
      diskSelfHelp: async ({ nowMs }) => ({
        ranAtMs: nowMs,
        historyPruned: 0,
        cronLogsPruned: 0,
        sessionsWalCheckpointed: false,
        npxTreesPruned: 0,
        npxBytesReclaimed: 0,
        errors: [],
      }),
      diskAttribution: noAttribution,
    });

    await vi.waitFor(() => {
      expect(getDiskSafeguardStatus().active).toBe(true);
      expect(getResourceMonitorSnapshot()?.disk).toBeTruthy();
    });
    expect(changes.map((event) => event.transition)).toEqual(["entered"]);

    freePercent = 6;
    await requestResourceDiskRefresh();
    expect(getDiskSafeguardStatus()).toMatchObject({ active: true, recoverySamples: 1 });
    await requestResourceDiskRefresh();
    expect(getDiskSafeguardStatus()).toMatchObject({ active: false, recoverySamples: 0 });
    expect(changes.map((event) => event.transition)).toEqual(["entered", "cleared"]);
    unsubscribe();
  });

  it("deduplicates concurrent explicit disk refreshes", async () => {
    let calls = 0;
    let releaseRefresh: (() => void) | undefined;
    let hold = false;
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 300, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => {
        calls += 1;
        if (hold) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return { totalBytes: 100 * GIB, freeBytes: 50 * GIB };
      },
      diskSelfHelp: async () => {
        throw new Error("must not run at ok");
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.disk).toBeTruthy();
    });
    const callsAfterBoot = calls;
    hold = true;

    const first = requestResourceDiskRefresh();
    const second = requestResourceDiskRefresh();
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf("function"));
    expect(calls).toBe(callsAfterBoot + 1);
    releaseRefresh?.();
    await Promise.all([first, second]);
    expect(calls).toBe(callsAfterBoot + 1);
  });

  it("queues a post-request sample when an older scheduled sample is already running", async () => {
    let calls = 0;
    let releaseBootSample: (() => void) | undefined;
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 300, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseBootSample = resolve;
          });
        }
        return { totalBytes: 100 * GIB, freeBytes: 50 * GIB };
      },
      diskSelfHelp: async () => {
        throw new Error("must not run at ok");
      },
      diskAttribution: noAttribution,
    });
    await vi.waitFor(() => expect(releaseBootSample).toBeTypeOf("function"));

    const refresh = requestResourceDiskRefresh();
    releaseBootSample?.();
    await refresh;

    expect(calls).toBe(2);
  });

  it("feeds a persistent test value through the real worst-mount safeguard path", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "disk-override-monitor-"));
    tempDirs.push(stateDir);
    await setDiskTestOverride(0.5, { stateDir });
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 300, disk: { sampleEveryTicks: 1 } } } as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      diskTestOverrideStateDir: stateDir,
      statfs: statfsAt(0.5),
      diskSelfHelp: async ({ nowMs }) => ({
        ranAtMs: nowMs,
        historyPruned: 0,
        cronLogsPruned: 0,
        sessionsWalCheckpointed: false,
        npxTreesPruned: 0,
        npxBytesReclaimed: 0,
        errors: [],
      }),
      diskAttribution: noAttribution,
    });

    await vi.waitFor(() => expect(getDiskSafeguardStatus().active).toBe(true));
    expect(getResourceMonitorSnapshot()?.disk?.mounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "development test override", fraction: 0.995 }),
      ]),
    );

    await clearDiskTestOverride({ stateDir, holdForSafeguardRecovery: true });
    await requestResourceDiskRefresh();
    await requestResourceDiskRefresh();
    expect(getDiskSafeguardStatus().active).toBe(false);
    expect(
      getResourceMonitorSnapshot()?.disk?.mounts.some(
        (mount) => mount.label === "development test override",
      ),
    ).toBe(false);
  });
});

// #223: the monitor is what wires disk pressure to the turn queue. The
// scheduler's own tests cover holds in isolation; this covers the wiring,
// which is the half that can silently stop calling and leave a full disk
// happily dispatching background fan-out.
describe("resource monitor disk -> turn queue holds (#223)", () => {
  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("holds background dispatch while disk is critical and releases when it recovers", async () => {
    let fraction = 0.99;
    running = startResourceMonitor({
      cfg: {} as never,
      reader: fakeReader(),
      markerPath: await makeMarkerPath(),
      diskTargets: await makeDiskTargets(),
      statfs: async () => ({
        totalBytes: 100 * GIB,
        freeBytes: Math.round((1 - fraction) * 100 * GIB),
      }),
      diskSelfHelp: async ({ nowMs }) => ({
        ranAtMs: nowMs,
        historyPruned: 0,
        cronLogsPruned: 0,
        sessionsWalCheckpointed: false,
        npxTreesPruned: 0,
        npxBytesReclaimed: 0,
        bytesReclaimed: 0,
        errors: [],
      }),
      diskAttribution: noAttribution,
    });

    await vi.waitFor(() => {
      const snapshot = getTurnBudgetSnapshot();
      expect(snapshot.backgroundHeld).toBe(true);
      expect(snapshot.holds.some((hold) => hold.key === "disk-critical")).toBe(true);
    });

    // Interactive work is never held by a disk hold: a full disk must not
    // take the operator's chat down with the fan-out.
    const interactive = await acquireTurnSlot({ class: "interactive" });
    interactive();

    fraction = 0.5;
    await requestResourceDiskRefresh();
    await vi.waitFor(() => {
      const snapshot = getTurnBudgetSnapshot();
      expect(snapshot.holds.some((hold) => hold.key === "disk-critical")).toBe(false);
    });
  });
});
