import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetResourceGovernorForTests } from "./resource-governor.js";
import type { CgroupReader } from "./resource-cgroup.js";
import {
  getResourceMonitorSnapshot,
  resetResourceMonitorForTests,
  startResourceMonitor,
  type ResourceMonitor,
} from "./resource-monitor.js";
import { setResourceDbPathForTests } from "./resource-store.js";

/**
 * #570, the stamp point. `lastTickAtMs` is written AFTER a tick completes, not
 * at entry, and this is the only test that can tell the difference.
 *
 * Stamped at entry, a tick that throws would still mark itself as having
 * happened, so the NEXT gap would look ordinary and the starvation would erase
 * its own evidence -- defeating the whole item, and invisibly, because every
 * other assertion here would still pass.
 *
 * Deliberately real time at a 1s cadence rather than fake timers: the tick is a
 * setTimeout rescheduled from `.finally()`, so faking the chain would be faking
 * the exact mechanism under test. The sibling suites avoid it for the same
 * reason.
 */

const GIB = 1024 ** 3;
const HALF_GIB = 512 * 1024 ** 2;
const tempDirs: string[] = [];
let running: ResourceMonitor | null = null;

/** A healthy container whose memory read fails on one nominated tick. */
function readerFailingOnCall(failOn: number): CgroupReader {
  let calls = 0;
  let usageUsec = 0;
  return {
    cgroupMode: "v2",
    readMemory: () => {
      calls += 1;
      if (calls === failOn) {
        throw new Error("cgroup read failed on this tick");
      }
      return {
        currentBytes: HALF_GIB,
        workingSetBytes: HALF_GIB,
        limitBytes: 4 * GIB,
        anonBytes: null,
        fileBytes: null,
        peakBytes: null,
        oomKillCount: null,
      };
    },
    readMemoryPressure: () => null,
    readCpu: () => {
      usageUsec += 100_000;
      return { usageUsec, throttledUsec: 0, cpuLimit: 4 };
    },
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

async function makeStateDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sample-gap-monitor-"));
  tempDirs.push(dir);
  return dir;
}

/** Poll rather than sleep a fixed span, so a slow box does not flake it. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

afterEach(async () => {
  running?.stop();
  running = null;
  resetResourceMonitorForTests();
  resetResourceGovernorForTests();
  setResourceDbPathForTests(null);
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })),
  );
});

describe("observed sample interval (#570)", () => {
  /**
   * Measured as a RATIO within one run, not against an absolute threshold.
   * The interval is counted from tick COMPLETION, so the ordinary gap is the
   * cadence plus however long a tick costs -- 2027ms for a 1s cadence on this
   * box. An absolute bound therefore measures tick duration, not the stamp
   * point: an earlier version of this test used 1800ms, which sat BELOW the
   * ordinary gap, so its control could never pass and its falsifier passed
   * trivially. The ratio is immune to that because both terms carry the same
   * tick cost.
   */
  it("a failed tick shows up as a doubled gap, not a normal one", async () => {
    const stateDir = await makeStateDir();
    setResourceDbPathForTests(path.join(stateDir, "history.db"));

    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 1, disk: { enabled: false } } } as never,
      // Fails once, several ticks in, so ordinary gaps are observed either side.
      reader: readerFailingOnCall(4),
      markerPath: path.join(stateDir, "last-pressure.json"),
    });

    const gaps: number[] = [];
    await waitFor(() => {
      const observed = getResourceMonitorSnapshot()?.observedIntervalMs;
      if (typeof observed === "number" && gaps.at(-1) !== observed) gaps.push(observed);
      return gaps.length >= 2 && Math.max(...gaps) >= Math.min(...gaps) * 1.8;
    }, 15_000);

    expect(gaps.length).toBeGreaterThanOrEqual(2);
    const ordinary = Math.min(...gaps);
    const worst = Math.max(...gaps);

    // Stamped at tick entry, the failed tick would mark itself present and every
    // gap would be one cadence: the starvation would erase its own evidence.
    expect(worst).toBeGreaterThanOrEqual(ordinary * 1.8);
  });
});
