/**
 * The seam that makes a periodic timer name itself.
 *
 * ai.host.example.com on 0.3.213 blocked for 205-453 ms on a strict 30 second cadence,
 * at 32 and 2 seconds past each minute, burning 46-96 per cent CPU through every
 * one of those windows -- and not one of those lines named anything, because the
 * runtime had two `recordLoopHolder` call sites and neither was on a timer.
 * These are the properties the seam has to hold for the next occurrence to be a
 * reading rather than another hypothesis.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeBusiestLoopHolderSinceLastRead } from "./loop-holders.js";
import {
  __resetPeriodicTasksForTest,
  runPeriodicTask,
  startPeriodicTask,
  takePeriodicTasksSinceLastRead,
} from "./periodic-tasks.js";

let clock: number;

beforeEach(() => {
  __resetPeriodicTasksForTest();
  takeBusiestLoopHolderSinceLastRead();
  clock = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetPeriodicTasksForTest();
  takeBusiestLoopHolderSinceLastRead();
});

describe("runPeriodicTask", () => {
  it("charges a synchronous tick to the timer's own name", () => {
    // The whole point. A 30 second timer whose body is a sweep or a prune holds
    // the loop for the length of that sweep, and the blocked line now carries
    // `busiest synchronous section: timer:<name>` instead of nothing.
    runPeriodicTask("vault-secret-sweep", () => {
      clock += 294;
    });

    expect(takeBusiestLoopHolderSinceLastRead()).toEqual({
      name: "timer:vault-secret-sweep",
      holds: 1,
      ms: 294,
    });
  });

  it("charges only the prefix of a tick that awaits, and names the task as running", async () => {
    // The other shape, and the reason the in-flight set exists at all:
    // `flow-cron-scan` awaits its subscription list before it parses a single
    // cron expression, so its synchronous prefix is nothing and a holder-only
    // instrument would report the same silence 0.3.213 reported.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = runPeriodicTask("flow-cron-scan", async () => {
      await gate;
      clock += 400;
    });

    expect(takeBusiestLoopHolderSinceLastRead(), "nothing ran before the first await").toBeNull();
    expect(takePeriodicTasksSinceLastRead()).toEqual(["flow-cron-scan"]);

    release?.();
    await pending;
  });

  it("keeps naming a task whose tick is still open, across every window it spans", async () => {
    // A tick slower than the 200 ms monitor window spans several of them, and
    // the block can land in any one. A set drained flat would name the task on
    // the first window and leave the rest blind -- which is the window the block
    // was actually in more often than not.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = runPeriodicTask("job-orchestration-poll", () => gate);

    expect(takePeriodicTasksSinceLastRead()).toEqual(["job-orchestration-poll"]);
    expect(takePeriodicTasksSinceLastRead()).toEqual(["job-orchestration-poll"]);

    release?.();
    await pending;
    await Promise.resolve();

    expect(takePeriodicTasksSinceLastRead(), "settled, so it belongs to no later window").toEqual([]);
  });

  it("drains the ran-set on every read, so a window is the last window", () => {
    // Same rule as the holder map. A name held over from an earlier window is
    // worse than naming nobody, because it reads as an answer.
    runPeriodicTask("diagnostic-heartbeat", () => undefined);
    expect(takePeriodicTasksSinceLastRead()).toEqual(["diagnostic-heartbeat"]);
    expect(takePeriodicTasksSinceLastRead()).toEqual([]);
  });

  it("reports every task that ran in one window, in a stable order", () => {
    runPeriodicTask("gateway-health-refresh", () => undefined);
    runPeriodicTask("bash-session-prune", () => undefined);

    expect(takePeriodicTasksSinceLastRead()).toEqual(["bash-session-prune", "gateway-health-refresh"]);
  });

  it("charges what a throwing tick spent before it threw, and still throws", () => {
    expect(() =>
      runPeriodicTask("usage-retention-prune", () => {
        clock += 120;
        throw new Error("prune failed");
      }),
    ).toThrow("prune failed");

    expect(takeBusiestLoopHolderSinceLastRead()).toEqual({
      name: "timer:usage-retention-prune",
      holds: 1,
      ms: 120,
    });
  });

  it("hands a rejection to the task's own handler and stops calling it in flight", async () => {
    // The seam attaches a settle handler to know when a tick ended, which would
    // otherwise mark the rejection handled and swallow the failure the call site
    // used to report. `onError` is where the call site's own `.catch` moves to.
    const onError = vi.fn();
    void runPeriodicTask(
      "routing-store-maintenance",
      async () => {
        throw new Error("key collection failed");
      },
      onError,
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "key collection failed" }));
    expect(takePeriodicTasksSinceLastRead()).toEqual(["routing-store-maintenance"]);
    expect(takePeriodicTasksSinceLastRead(), "no longer in flight").toEqual([]);
  });

  it("ignores a tick too short to have blocked anything", () => {
    // Most ticks are instant, and most of them fire on every tenant. Keeping the
    // zeros would grow the holder map with names that can never win it.
    runPeriodicTask("chat-index-orphan-sweep", () => undefined);
    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });
});

describe("startPeriodicTask", () => {
  it("arms one interval at the task's period and returns the handle the caller clears", () => {
    const handle = { unref: vi.fn() };
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((() => handle) as unknown as typeof setInterval);

    const returned = startPeriodicTask({ name: "media-cleanup", intervalMs: 3_600_000, run: () => undefined });

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(3_600_000);
    expect(returned).toBe(handle as unknown as ReturnType<typeof setInterval>);
  });

  it("unrefs only when the call site asked it to", () => {
    // Whether a timer may hold the process open is a decision each call site
    // already made, and a seam that quietly changed it would turn a diagnostic
    // into a shutdown bug.
    const handles: Array<{ unref: ReturnType<typeof vi.fn> }> = [];
    vi.spyOn(globalThis, "setInterval").mockImplementation((() => {
      const handle = { unref: vi.fn() };
      handles.push(handle);
      return handle;
    }) as unknown as typeof setInterval);

    startPeriodicTask({ name: "kept-alive", intervalMs: 1_000, run: () => undefined });
    startPeriodicTask({ name: "let-go", intervalMs: 1_000, run: () => undefined, unref: true });

    expect(handles[0]?.unref).not.toHaveBeenCalled();
    expect(handles[1]?.unref).toHaveBeenCalledTimes(1);
  });

  it("measures each tick the interval fires", () => {
    let tick: (() => void) | undefined;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
      tick = fn;
      return { unref: vi.fn() };
    }) as unknown as typeof setInterval);

    startPeriodicTask({
      name: "gateway-dedupe-sweep",
      intervalMs: 71_000,
      run: () => {
        clock += 205;
      },
    });
    tick?.();

    expect(takeBusiestLoopHolderSinceLastRead()).toEqual({
      name: "timer:gateway-dedupe-sweep",
      holds: 1,
      ms: 205,
    });
    expect(takePeriodicTasksSinceLastRead()).toEqual(["gateway-dedupe-sweep"]);
  });
});
