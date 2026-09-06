/**
 * The event-loop lag monitor (#685).
 *
 * The monitor is started from the boot sequence, and the boot sequence runs
 * again on every in-process reload, so the property that matters is that a
 * second start is a no-op rather than a second interval. The clock and the
 * interval are both scripted here (a spy over `setInterval` and over
 * `Date.now`) so the lag arithmetic is observed rather than waited for: a
 * timing-based version of this suite would pin nothing on a loaded box.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueCommandInLane, takeBusiestLaneSinceLastRead } from "../process/command-queue.js";
import {
  EVENT_LOOP_BLOCKED_THRESHOLD_MS,
  EVENT_LOOP_CHECK_MS,
  isEventLoopMonitorRunning,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from "./event-loop-monitor.js";
import { recordLoopHolder, takeBusiestLoopHolderSinceLastRead } from "./loop-holders.js";

type Tick = () => void;

let ticks: Tick[];
let handles: Array<{ unref: ReturnType<typeof vi.fn> }>;
let clock: number;
const log = { warn: vi.fn() };

beforeEach(() => {
  stopEventLoopMonitor();
  ticks = [];
  handles = [];
  clock = 1_000;
  log.warn.mockClear();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: Tick, _ms?: number) => {
    ticks.push(fn);
    const handle = { unref: vi.fn() };
    handles.push(handle);
    return handle as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval);
  vi.spyOn(globalThis, "clearInterval").mockImplementation((() => {}) as typeof clearInterval);
});

afterEach(() => {
  vi.restoreAllMocks();
  stopEventLoopMonitor();
});

describe("startEventLoopMonitor", () => {
  it("starts one interval at the check period and never lets the process wait on it", () => {
    startEventLoopMonitor(log);

    expect(vi.mocked(globalThis.setInterval)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(globalThis.setInterval).mock.calls[0]?.[1]).toBe(EVENT_LOOP_CHECK_MS);
    expect(handles[0]?.unref).toHaveBeenCalledTimes(1);
    expect(isEventLoopMonitorRunning()).toBe(true);
  });

  it("is a no-op on a second call, which is what a reload does (#685)", () => {
    startEventLoopMonitor(log);
    startEventLoopMonitor(log);
    startEventLoopMonitor(log);

    expect(vi.mocked(globalThis.setInterval)).toHaveBeenCalledTimes(1);
    expect(ticks).toHaveLength(1);
    expect(isEventLoopMonitorRunning()).toBe(true);
  });

  it("says nothing while the loop keeps up", () => {
    startEventLoopMonitor(log);
    for (let i = 0; i < 5; i += 1) {
      clock += EVENT_LOOP_CHECK_MS;
      ticks[0]?.();
    }
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("warns with the measured lag when the loop was blocked past the threshold", () => {
    startEventLoopMonitor(log);
    // First tick establishes the baseline.
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    // Then the loop is held for nearly a second.
    clock += EVENT_LOOP_CHECK_MS + 700;
    ticks[0]?.();

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(`[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms)`);
  });

  it("names the busiest lane of the window it blocked in", async () => {
    // The 0.3.196 tenant's `[event-loop] blocked for 11023ms` named nothing, and
    // that is what cost three releases: every other timing in the log is wall
    // time measured across awaits, so on a congested loop a workspace crawl, a
    // turn phase and an RPC response all inflate together and every one of them
    // reads as a suspect. Lane time is work that actually ran.
    //
    // The clock is scripted here, so the lane task's recorded duration is the
    // scripted advance rather than anything this box was doing at the time.
    takeBusiestLaneSinceLastRead(); // drop whatever an earlier case left
    takeBusiestLoopHolderSinceLastRead();
    const lane = "session:agent:main:dashboard:monitor-case";

    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    // The lane task IS the block: it advances the scripted clock by 900 ms, so
    // the next tick measures 900 - 200 and the lane it names is the one that
    // spent them. Nothing here depends on what this box was doing at the time.
    await enqueueCommandInLane(lane, async () => {
      clock += 900;
    });
    // ...and a cheaper synchronous holder in the same window, from the other
    // map. BOTH are named: a section runs inside a lane task, the lane's wall
    // total is always the larger number, and a comparison would therefore print
    // the lane and drop the call every time.
    recordLoopHolder("system-entry:tail", 4);
    ticks[0]?.();

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toBe(
      `[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms` +
        `; busiest lane in that window: ${lane} (1 task(s), 900ms, 900ms of it synchronous)` +
        `; busiest synchronous section: system-entry:tail (1 hold(s), 4ms))`,
    );
  });

  it("separates a lane task that HELD the loop from one that merely took a while", async () => {
    // The 0.3.197 tenant's worst block read
    // `blocked for 12848ms ... session:agent:main:main (1 task(s), 12948ms)`,
    // and that line cannot distinguish the two cases below. Lane totals are
    // WALL time: a turn that waited thirteen seconds on a model occupied its
    // lane for thirteen seconds and the loop for none of them. The synchronous
    // share is the number that says which happened, and it is what sent this
    // lane to `SessionManager.open` rather than to another elimination.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    // A task that spends its whole life awaiting: the scripted clock advances
    // AFTER the first await, so its prefix is nothing.
    await enqueueCommandInLane("session:agent:main:awaiting", async () => {
      await Promise.resolve();
      clock += 900;
    });
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      `[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms` +
        `; busiest lane in that window: session:agent:main:awaiting (1 task(s), 900ms, 0ms of it synchronous))`,
    );

    // The same 900 ms, spent before the first await.
    log.warn.mockClear();
    await enqueueCommandInLane("session:agent:main:holding", async () => {
      clock += 900;
      await Promise.resolve();
    });
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      `[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms` +
        `; busiest lane in that window: session:agent:main:holding (1 task(s), 900ms, 900ms of it synchronous))`,
    );
  });

  it("names a synchronous holder that is not a lane task at all", () => {
    // The 196 lane's residue was one 873-1623 ms block per burst window that
    // named NO lane, was not garbage collection and was not the lane drain. It
    // shipped named by elimination because nothing in the runtime could
    // attribute synchronous work outside the command queue. This is that gap:
    // any call site may charge its own synchronous time to a name, and the
    // warning treats it exactly like a lane's.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    recordLoopHolder("system-entry:whole-file:header_not_current", 850);
    recordLoopHolder("session:agent:dev:main", 40);
    clock += EVENT_LOOP_CHECK_MS + 700;
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      `[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms` +
        `; busiest synchronous section: system-entry:whole-file:header_not_current (1 hold(s), 850ms))`,
    );
  });

  it("says nothing about holders when none ran in the window", () => {
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 700;
    ticks[0]?.();

    // A block with no holder behind it says so by omission rather than by
    // naming an innocent lane from some earlier window.
    expect(log.warn).toHaveBeenCalledWith(`[event-loop] blocked for 700ms (check interval: ${EVENT_LOOP_CHECK_MS}ms)`);
  });

  it("stays quiet at the threshold and speaks just past it", () => {
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();

    clock += EVENT_LOOP_CHECK_MS + EVENT_LOOP_BLOCKED_THRESHOLD_MS;
    ticks[0]?.();
    expect(log.warn, "exactly at the threshold is not blocked enough to report").not.toHaveBeenCalled();

    clock += EVENT_LOOP_CHECK_MS + EVENT_LOOP_BLOCKED_THRESHOLD_MS + 1;
    ticks[0]?.();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("stopEventLoopMonitor", () => {
  it("clears the interval and lets a later start make a new one", () => {
    startEventLoopMonitor(log);
    const started = handles[0];

    stopEventLoopMonitor();
    expect(vi.mocked(globalThis.clearInterval)).toHaveBeenCalledWith(started);
    expect(isEventLoopMonitorRunning()).toBe(false);

    startEventLoopMonitor(log);
    expect(vi.mocked(globalThis.setInterval)).toHaveBeenCalledTimes(2);
    expect(isEventLoopMonitorRunning()).toBe(true);
  });

  it("is safe to call when nothing is running", () => {
    expect(isEventLoopMonitorRunning()).toBe(false);
    expect(() => stopEventLoopMonitor()).not.toThrow();
    expect(vi.mocked(globalThis.clearInterval)).not.toHaveBeenCalled();
  });
});
