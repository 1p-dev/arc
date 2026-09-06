import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CgroupReader } from "./resource-cgroup.js";
import { resetResourceGovernorForTests } from "./resource-governor.js";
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
    readMemoryEnvelope: () => ({ nodeTotalBytes: null, nodeAvailableBytes: null, requestBytes: null }),
    readCpu: () => {
      usageUsec += 100_000;
      return { usageUsec, throttledUsec: 0, cpuLimit: 4 };
    },
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

/** A healthy container whose memory read deliberately takes `costMs`. */
function slowReader(costMs: number): CgroupReader {
  let usageUsec = 0;
  const spin = (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* hold the loop, the way a GC pause or a heavy tick would */
    }
  };
  return {
    cgroupMode: "v2",
    readMemory: () => {
      spin(costMs);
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
    readMemoryEnvelope: () => ({ nodeTotalBytes: null, nodeAvailableBytes: null, requestBytes: null }),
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
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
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
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 })),
  );
});

describe("observed sample interval (#570)", () => {
  /**
   * Measured as a RATIO within one run, not against an absolute threshold.
   *
   * An earlier version used an absolute 1800ms bound and proved nothing: its
   * control could never pass and its falsifier passed on every tick. The
   * explanation recorded at the time -- "the ordinary gap is the cadence plus
   * tick cost, 2027ms for a 1s cadence" -- was a false mechanism under a true
   * number. `sampleSeconds` is CLAMPED to a minimum of 2, so `sampleSeconds: 1`
   * has always meant a 2000ms cadence; the 2027 was that cadence plus ~27ms of
   * tick cost, not 1000 plus 1027. The ratio never depended on which it was,
   * which is why the test was right for a wrong reason and is kept.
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
      if (typeof observed === "number" && gaps.at(-1) !== observed) {
        gaps.push(observed);
      }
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

/**
 * #575, the scheduler. The tick used to be rescheduled from `.finally()`, so
 * the cadence was "interval plus however long the tick took" and every slow
 * tick compounded into the next gap. Now the next fire is computed from when
 * this tick STARTED, so a tick's own cost no longer stretches the cadence --
 * which is what makes a measured gap mean the box rather than our backlog.
 */
describe("fixed-interval scheduling (#575)", () => {
  it("a slow tick does not stretch the cadence by its own cost", async () => {
    const stateDir = await makeStateDir();
    setResourceDbPathForTests(path.join(stateDir, "history.db"));

    // `sampleSeconds` is clamped to a minimum of 2, so this is a 2000ms
    // cadence and says so. Each tick costs ~600ms of it. Scheduled from
    // completion the gap would be ~2600ms; scheduled from start it stays at
    // 2000ms, measured on this box at exactly 2000, 2000, 2000, 2001, 2001.
    running = startResourceMonitor({
      cfg: { resources: { sampleSeconds: 2, disk: { enabled: false } } } as never,
      reader: slowReader(600),
      markerPath: path.join(stateDir, "last-pressure.json"),
    });

    // Keyed on the tick's own timestamp, NOT on the gap value: a fixed-interval
    // scheduler produces IDENTICAL gaps by design, and a dedupe on the value
    // silently drops them -- the first version of this test collected one gap
    // and timed out.
    const gapsByTick = new Map<number, number>();
    await waitFor(() => {
      const snap = getResourceMonitorSnapshot();
      if (snap && typeof snap.observedIntervalMs === "number") {
        gapsByTick.set(snap.atMs, snap.observedIntervalMs);
      }
      return gapsByTick.size >= 3;
    }, 15_000);

    const gaps = [...gapsByTick.values()];
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    // The midpoint between the two schedulers' predictions, as a median so one
    // hiccup on a loaded box cannot decide it.
    const sorted = [...gaps].toSorted((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    expect(median).toBeLessThan(2_300);
  });
});
