import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CgroupReader } from "./resource-cgroup.js";
import {
  clearCpuTestOverride,
  resetCpuTestOverrideForTests,
  setCpuTestOverride,
} from "./resource-cpu-test-override.js";
import { resetResourceGovernorForTests } from "./resource-governor.js";
import {
  getResourceMonitorSnapshot,
  resetResourceMonitorForTests,
  startResourceMonitor,
  type ResourceMonitor,
} from "./resource-monitor.js";
import { setResourceDbPathForTests } from "./resource-store.js";

// #432: covers the wiring the override adds -- that an injected value reaches
// the number the CPU tracker consumes, is visible on the snapshot while
// active, and disappears on clear.
//
// Escalation TIMING is deliberately not re-tested here. The tracker's sustain
// window is real wall-clock (45s of coverage before it trusts a mean), so a
// faithful test would either sleep for a minute or fake the monitor's whole
// timer chain; both would only re-prove what resource-cpu.test.ts already
// covers against a synthetic clock, with resource-governor.test.ts covering
// the join into posture. The end-to-end ladder was instead driven live
// through this override -- see the #432 verification comment.

const GIB = 1024 ** 3;
const HALF_GIB = 512 * 1024 ** 2;
const tempDirs: string[] = [];
let running: ResourceMonitor | null = null;

/** A quota'd container whose real throttling is always zero. */
function fakeReader(): CgroupReader {
  let usageUsec = 0;
  return {
    cgroupMode: "v2",
    readMemory: () => ({
      currentBytes: HALF_GIB,
      workingSetBytes: HALF_GIB,
      limitBytes: 4 * GIB,
      anonBytes: null,
      fileBytes: null,
    }),
    readMemoryPressure: () => null,
    readMemoryEnvelope: () => ({ nodeTotalBytes: null, nodeAvailableBytes: null, requestBytes: null }),
    readCpu: () => {
      usageUsec += 100_000;
      return { usageUsec, throttledUsec: 0, cpuLimit: 4 };
    },
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

async function makeStateDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cpu-override-monitor-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  running?.stop();
  running = null;
  resetResourceMonitorForTests();
  resetResourceGovernorForTests();
  resetCpuTestOverrideForTests();
  setResourceDbPathForTests(null);
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })),
  );
});

describe("cpu test override wiring (#432)", () => {
  it("an injected value reaches the snapshot and is visible while active", async () => {
    const stateDir = await makeStateDir();
    setResourceDbPathForTests(path.join(stateDir, "history.db"));
    await setCpuTestOverride(72, { stateDir });

    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 1, disk: { enabled: false } } } as never,
      reader: fakeReader(),
      markerPath: path.join(stateDir, "last-pressure.json"),
      diskTestOverrideStateDir: stateDir,
    });

    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()).toBeTruthy();
    });
    const snapshot = getResourceMonitorSnapshot();
    // This IS the tracker's input: the number it means to threshold on.
    expect(snapshot?.cpu.throttledPercent).toBe(72);
    expect(snapshot?.cpu.cpuLimit).toBe(4);
    // The instance must always be able to say it is in a simulated state.
    expect(snapshot?.cpuTestOverride).toEqual({
      active: true,
      throttledPercent: 72,
      updatedAtMs: expect.any(Number),
    });
    // Memory is untouched by a CPU simulation.
    expect(snapshot?.state).toBe("ok");
  }, 20_000);

  it("clearing returns the real reading and drops the marker from the snapshot", async () => {
    const stateDir = await makeStateDir();
    setResourceDbPathForTests(path.join(stateDir, "history.db"));
    await setCpuTestOverride(72, { stateDir });

    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 1, disk: { enabled: false } } } as never,
      reader: fakeReader(),
      markerPath: path.join(stateDir, "last-pressure.json"),
      diskTestOverrideStateDir: stateDir,
    });
    await vi.waitFor(() => {
      expect(getResourceMonitorSnapshot()?.cpu.throttledPercent).toBe(72);
    });

    await clearCpuTestOverride({ stateDir });
    // The next natural tick re-reads reality; the fake reader never throttles.
    await vi.waitFor(
      () => {
        expect(getResourceMonitorSnapshot()?.cpu.throttledPercent).toBe(0);
      },
      { timeout: 8_000, interval: 100 },
    );
    expect(getResourceMonitorSnapshot()?.cpuTestOverride).toBeUndefined();
  }, 20_000);
});
