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
import {
  EVENT_LOOP_BLOCKED_THRESHOLD_MS,
  EVENT_LOOP_CHECK_MS,
  isEventLoopMonitorRunning,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from "./event-loop-monitor.js";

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
