import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CgroupReader, MemoryEnvelope } from "./resource-cgroup.js";
import { resetResourceGovernorForTests } from "./resource-governor.js";
import {
  getResourceMonitorSnapshot,
  resetResourceMonitorForTests,
  startResourceMonitor,
  type ResourceMonitor,
} from "./resource-monitor.js";
import {
  queryResourceEvents,
  queryResourceSamples,
  RESOLUTION_RAW,
  setResourceDbPathForTests,
} from "./resource-store.js";

/**
 * The monitor half of the eviction the fraction could not see
 * (fix-memory-eviction-195). Tenant `1a2b3c4e` ran with a 6 GiB container
 * limit on a node with 5.77 GiB allocatable: `elevated` needed 4608 MiB and
 * the kubelet always fired first, so the pod was evicted while this sampler
 * read 0.40 and emitted nothing.
 *
 * These cases drive the real monitor over fake cgroup readings, because the
 * thing under test is the wiring: which number reaches the tracker, what the
 * snapshot carries, and what lands in history.db.
 */

const MIB = 1024 ** 2;
const tempDirs: string[] = [];
let running: ResourceMonitor | null = null;

function reader(params: { workingSetMiB: number; limitMiB: number; envelope: MemoryEnvelope }): CgroupReader {
  let usageUsec = 0;
  return {
    cgroupMode: "v2",
    readMemory: () => ({
      currentBytes: params.workingSetMiB * MIB,
      workingSetBytes: params.workingSetMiB * MIB,
      limitBytes: params.limitMiB * MIB,
      anonBytes: params.workingSetMiB * MIB,
      fileBytes: 0,
      peakBytes: null,
      oomKillCount: null,
    }),
    readMemoryPressure: () => null,
    readMemoryEnvelope: () => params.envelope,
    readCpu: () => {
      usageUsec += 100_000;
      return { usageUsec, throttledUsec: 0, cpuLimit: 4 };
    },
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

/** The node the eviction happened on: 7747 MiB of capacity. */
const TENANT_NODE = { nodeTotalBytes: 7747 * MIB, requestBytes: 1536 * MIB };

async function makeStateDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ceiling-monitor-"));
  tempDirs.push(dir);
  return dir;
}

async function waitForSnapshot(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = getResourceMonitorSnapshot();
    if (snapshot) {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return getResourceMonitorSnapshot();
}

async function start(params: Parameters<typeof reader>[0]) {
  const stateDir = await makeStateDir();
  setResourceDbPathForTests(path.join(stateDir, "history.db"));
  running = startResourceMonitor({
    cfg: { resources: { sampleSeconds: 1, disk: { enabled: false } } } as never,
    reader: reader(params),
    markerPath: path.join(stateDir, "last-pressure.json"),
  });
  return waitForSnapshot();
}

afterEach(async () => {
  running?.stop();
  running = null;
  resetResourceMonitorForTests();
  resetResourceGovernorForTests();
  setResourceDbPathForTests(null);
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })),
  );
});

describe("the monitor measures against the ceiling", () => {
  it("reads the burst that was evicted as elevated, where the limit reads ok", async () => {
    const snapshot = await start({
      workingSetMiB: 4300,
      limitMiB: 6144,
      envelope: { ...TENANT_NODE, nodeAvailableBytes: 1201 * MIB },
    });
    expect(snapshot).not.toBeNull();
    // What the limit alone said at this exact reading, and why nothing fired.
    expect((4300 * MIB) / (6144 * MIB)).toBeLessThan(0.75);
    expect(snapshot?.state).toBe("elevated");
    expect(snapshot?.memory.fraction ?? 0).toBeGreaterThanOrEqual(0.75);
    expect(snapshot?.memory.ceilingBoundBy).toBe("floor");
    // The limit is still reported, unchanged: the ceiling is an addition to
    // the snapshot, not a rewrite of what the cgroup said.
    expect(snapshot?.memory.limitBytes).toBe(6144 * MIB);
    expect(snapshot?.memory.nodeAvailableBytes).toBe(1201 * MIB);
    expect(snapshot?.memory.requestBytes).toBe(1536 * MIB);
  });

  it("leaves an ordinary install measuring against its limit, to the byte", async () => {
    const snapshot = await start({
      workingSetMiB: 3600,
      limitMiB: 4096,
      envelope: { nodeTotalBytes: 16384 * MIB, nodeAvailableBytes: 9000 * MIB, requestBytes: null },
    });
    expect(snapshot?.memory.ceilingBytes).toBe(4096 * MIB);
    expect(snapshot?.memory.ceilingBoundBy).toBe("limit");
    expect(snapshot?.memory.fraction).toBeCloseTo(3600 / 4096, 6);
    expect(snapshot?.state).toBe("high");
  });

  it("stays quiet at the tenant's idle usage", async () => {
    const snapshot = await start({
      workingSetMiB: 1536,
      limitMiB: 6144,
      envelope: { ...TENANT_NODE, nodeAvailableBytes: 4123 * MIB },
    });
    expect(snapshot?.state).toBe("ok");
    expect(snapshot?.memory.ceilingBoundBy).toBe("node");
    expect(snapshot?.memory.ceilingBytes).toBe((1536 + 4123 - 256) * MIB);
  });
});

describe("the ceiling is on the record", () => {
  it("names every input once at boot, in the history db", async () => {
    await start({
      workingSetMiB: 1536,
      limitMiB: 6144,
      envelope: { ...TENANT_NODE, nodeAvailableBytes: 4123 * MIB },
    });
    const events = queryResourceEvents({ fromMs: 0, toMs: Date.now() + 60_000 }).filter(
      (e) => e.kind === "memory-ceiling",
    );
    expect(events).toHaveLength(1);
    expect(events[0].detail).toMatchObject({
      to: "node",
      limitBytes: 6144 * MIB,
      nodeAvailableBytes: 4123 * MIB,
      nodeTotalBytes: 7747 * MIB,
      requestBytes: 1536 * MIB,
    });
  });

  it("records the ceiling on the sample series, beside the limit", async () => {
    const snapshot = await start({
      workingSetMiB: 1536,
      limitMiB: 6144,
      envelope: { ...TENANT_NODE, nodeAvailableBytes: 4123 * MIB },
    });
    const samples = queryResourceSamples({
      fromMs: 0,
      toMs: Date.now() + 60_000,
      resolution: RESOLUTION_RAW,
    });
    expect(samples.length).toBeGreaterThanOrEqual(1);
    expect(samples[0].memLimitBytes).toBe(6144 * MIB);
    expect(samples[0].memCeilingBytes).toBe(snapshot?.memory.ceilingBytes);
  });
});
