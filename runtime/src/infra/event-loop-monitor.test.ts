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
  RECENT_BLOCK_WINDOW_MS,
  recentEventLoopBlocks,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from "./event-loop-monitor.js";
import { recordLoopHolder, takeBusiestLoopHolderSinceLastRead } from "./loop-holders.js";
import { __resetPeriodicTasksForTest, runPeriodicTask, takePeriodicTasksSinceLastRead } from "./periodic-tasks.js";
import { __testing as queueReportTesting, recentLoopBlocks } from "./queue-metrics-report.js";
import { __testing as queueMetricsTesting, queueEnqueued } from "./queue-metrics.js";

// The late boot steps the blocked line names (#64), scripted like the clock.
const lateSteps = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock("./boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./boot-profiler.js")>()),
  openLateBootStepNames: () => [...lateSteps.names],
}));

// The steady-state profiler (#T-1480b818ebe6) is scripted too: its clause is pinned below, and a real one would start
// an inspector capture on every scripted long block.
const steady = vi.hoisted(() => ({
  clause: "",
  calls: [] as Array<{ lagMs: number; blocked: boolean }>,
  clocks: [] as Array<number | undefined>,
}));
vi.mock("./steady-block-profiler.js", () => ({
  observeSteadyLoopLag: (lagMs: number, blocked: boolean, _log: unknown, nowMs?: number) => {
    steady.calls.push({ lagMs, blocked });
    steady.clocks.push(nowMs);
    return steady.clause;
  },
}));

type Tick = () => void;

let ticks: Tick[];
let handles: Array<{ unref: ReturnType<typeof vi.fn> }>;
let clock: number;
/** Scripted like the clock, in MICROSECONDS, because `process.cpuUsage()` is. */
let cpuUserUs: number;
let cpuSystemUs: number;
const log = { warn: vi.fn(), info: vi.fn() };

/**
 * The expected line. Composed rather than written out, because the CPU clause is
 * on EVERY blocked line -- it is the one attribution the monitor can always
 * make -- and spelling it into a dozen assertions would hide the clause each
 * case actually exists to pin.
 */
function blockedLine(params: { lagMs: number; userMs?: number; systemMs?: number; suspect?: string }): string {
  const userMs = params.userMs ?? 0;
  const systemMs = params.systemMs ?? 0;
  const windowMs = params.lagMs + EVENT_LOOP_CHECK_MS;
  const share = Math.round(((userMs + systemMs) / windowMs) * 100);
  return (
    `[event-loop] blocked for ${params.lagMs}ms (check interval: ${EVENT_LOOP_CHECK_MS}ms` +
    `; cpu in that window: ${userMs}ms user + ${systemMs}ms system of ${windowMs}ms wall (${share}%)` +
    `${params.suspect ?? ""})`
  );
}

beforeEach(() => {
  stopEventLoopMonitor();
  __resetPeriodicTasksForTest();
  ticks = [];
  handles = [];
  clock = 1_000;
  cpuUserUs = 0;
  cpuSystemUs = 0;
  lateSteps.names = [];
  log.warn.mockClear();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(process, "cpuUsage").mockImplementation((() => ({
    user: cpuUserUs,
    system: cpuSystemUs,
  })) as unknown as typeof process.cpuUsage);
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
  __resetPeriodicTasksForTest();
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
    expect(log.warn).toHaveBeenCalledWith(blockedLine({ lagMs: 700 }));
  });

  it("names the deepest queue, keeps the block for system.queues.status, and rolls the minute report", () => {
    queueMetricsTesting.reset();
    queueReportTesting.reset(clock);
    queueEnqueued("lane:main", 6);
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 450;
    ticks[0]?.();

    expect(log.warn).toHaveBeenCalledWith(
      blockedLine({ lagMs: 450, suspect: "; deepest queue: lane:main (6 waiting)" }),
    );
    expect(recentLoopBlocks().at(-1)).toMatchObject({ lagMs: 450 });
    expect(recentLoopBlocks().at(-1)?.suspect).toContain("deepest queue: lane:main (6 waiting)");

    expect(log.info).not.toHaveBeenCalled();
    clock += 60_000;
    ticks[0]?.();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("evt=queue-window queue=lane:main depth=6"));
    queueMetricsTesting.reset();
  });

  it("fails open when the queue metrics throw: the tick carries on and warns once", () => {
    queueMetricsTesting.reset();
    queueReportTesting.reset(clock);
    queueEnqueued("lane:main", 2);
    // A logger that throws on every minute line stands in for any bug in the
    // report: before the guard, this was an uncaughtException in a timer.
    const throwingLog = {
      warn: vi.fn(),
      info: vi.fn(() => {
        throw new Error("log sink closed");
      }),
    };
    startEventLoopMonitor(throwingLog);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += 60_000;
    expect(() => ticks[0]?.()).not.toThrow();
    clock += 60_000;
    expect(() => ticks[0]?.()).not.toThrow();

    const failures = throwingLog.warn.mock.calls.filter((c) => String(c[0]).includes("evt=queue-metrics-failed"));
    expect(failures).toHaveLength(1);
    expect(String(failures[0]?.[0])).toContain("log sink closed");
    // The block lines themselves still come out, deepest queue included.
    const blocks = throwingLog.warn.mock.calls.filter((c) => String(c[0]).startsWith("[event-loop] blocked"));
    expect(blocks).toHaveLength(2);
    expect(String(blocks[1]?.[0])).toContain("deepest queue: lane:main (2 waiting)");
    queueMetricsTesting.reset();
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
      blockedLine({
        lagMs: 700,
        suspect:
          `; busiest lane in that window: ${lane} (1 task(s), 900ms, 900ms of it synchronous)` +
          "; busiest synchronous section: system-entry:tail (1 hold(s), 4ms)" +
          "; tracked synchronous time: 900ms; untracked: 0ms of the 700ms block",
      }),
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
      blockedLine({
        lagMs: 700,
        suspect:
          "; busiest lane in that window: session:agent:main:awaiting (1 task(s), 900ms, 0ms of it synchronous)" +
          "; tracked synchronous time: 0ms; untracked: 700ms of the 700ms block",
      }),
    );

    // The same 900 ms, spent before the first await.
    log.warn.mockClear();
    await enqueueCommandInLane("session:agent:main:holding", async () => {
      clock += 900;
      await Promise.resolve();
    });
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      blockedLine({
        lagMs: 700,
        suspect:
          "; busiest lane in that window: session:agent:main:holding (1 task(s), 900ms, 900ms of it synchronous)" +
          "; tracked synchronous time: 900ms; untracked: 0ms of the 700ms block",
      }),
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
      blockedLine({
        lagMs: 700,
        suspect:
          "; busiest synchronous section: system-entry:whole-file:header_not_current (1 hold(s), 850ms)" +
          "; tracked synchronous time: 890ms; untracked: 0ms of the 700ms block",
      }),
    );
  });

  it("names the periodic timer whose synchronous tick held the loop", () => {
    // The reading this lane exists for. tenant-1a2b3c4e on 0.3.213 blocked for
    // 205-453 ms on a strict 30 second cadence at 32 and 2 seconds past each
    // minute, at 46-96 per cent CPU, and every one of those lines named nothing:
    // `recordLoopHolder` had two call sites in the whole runtime and neither was
    // on a timer. A tick through the periodic seam reaches the blocked line as
    // both a named section and a named task.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    takePeriodicTasksSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    // The timer IS the block: its synchronous body advances the scripted clock
    // by 421 ms, which is the worst of the eight readings above.
    runPeriodicTask("vault-secret-sweep", () => {
      clock += 421;
    });
    cpuUserUs += 400_000;
    cpuSystemUs += 21_000;
    ticks[0]?.();

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toBe(
      blockedLine({
        lagMs: 221,
        userMs: 400,
        systemMs: 21,
        suspect:
          "; busiest synchronous section: timer:vault-secret-sweep (1 hold(s), 421ms)" +
          "; tracked synchronous time: 421ms; untracked: 0ms of the 221ms block" +
          "; periodic tasks in that window: vault-secret-sweep",
      }),
    );
  });

  it("keeps the busiest section's own time apart from the time nobody tracked", () => {
    // mai, 21 Dec: `blocked for 2231ms ... busiest synchronous section:
    // sqlite:session-input:enqueue (2 hold(s), 28ms)` read as the enqueue's
    // block, and the enqueue held 28 ms of it. The tracked sum and the untracked
    // remainder are fields of their own, so nobody pins 2,203 ms on 28.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    recordLoopHolder("sqlite:session-input:enqueue", 20);
    recordLoopHolder("sqlite:session-input:enqueue", 8);
    cpuUserUs += 772_000;
    cpuSystemUs += 432_000;
    clock += EVENT_LOOP_CHECK_MS + 2231;
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      blockedLine({
        lagMs: 2231,
        userMs: 772,
        systemMs: 432,
        suspect:
          "; busiest synchronous section: sqlite:session-input:enqueue (2 hold(s), 28ms)" +
          "; tracked synchronous time: 28ms; untracked: 2203ms of the 2231ms block",
      }),
    );
  });

  it("counts every section in the tracked time, not only the busiest", () => {
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    recordLoopHolder("session-store:read-all:main", 300);
    recordLoopHolder("system-entry:tail", 100);
    clock += EVENT_LOOP_CHECK_MS + 1000;
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      blockedLine({
        lagMs: 1000,
        suspect:
          "; busiest synchronous section: session-store:read-all:main (1 hold(s), 300ms)" +
          "; tracked synchronous time: 400ms; untracked: 600ms of the 1000ms block",
      }),
    );
  });

  it("names a periodic timer that was merely open across the window, without charging it loop time", () => {
    // The half the holder clause cannot see. A tick that awaits before it does
    // its work has a synchronous prefix of nothing, so it can only appear as an
    // in-flight name -- and it must NOT appear as a holder, because wall time in
    // that map would let an idle task outbid the section that held the loop.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    takePeriodicTasksSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    void runPeriodicTask("flow-cron-scan", () => gate);
    // Something else entirely spent the window.
    recordLoopHolder("session-store:read-all:main", 260);
    clock += EVENT_LOOP_CHECK_MS + 300;
    ticks[0]?.();

    expect(log.warn.mock.calls[0]?.[0]).toBe(
      blockedLine({
        lagMs: 300,
        suspect:
          "; busiest synchronous section: session-store:read-all:main (1 hold(s), 260ms)" +
          "; tracked synchronous time: 260ms; untracked: 40ms of the 300ms block" +
          "; periodic tasks in that window: flow-cron-scan",
      }),
    );

    release?.();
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
    expect(log.warn).toHaveBeenCalledWith(blockedLine({ lagMs: 700 }));
  });

  it("separates a block that burned CPU from one that was merely waited through", () => {
    // The reason this clause exists. Across the 0.3.210 shakedown of
    // tenant-1a2b3c4e and the mai int-4..int-8 probes, 219 of 222 blocked lines on
    // the tenant and 78 of 78 on mai named neither a lane nor a section, and
    // three investigations could not say whether the process had been busy or
    // idle through them -- a distinction that decides whether the next reader
    // profiles the runtime or looks at the box.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    // Busy: the whole window went in user code, which is our own synchronous
    // work or our own garbage collection and nobody else's problem.
    clock += EVENT_LOOP_CHECK_MS + 700;
    cpuUserUs += 880_000;
    cpuSystemUs += 20_000;
    ticks[0]?.();
    expect(log.warn.mock.calls[0]?.[0]).toBe(blockedLine({ lagMs: 700, userMs: 880, systemMs: 20 }));

    // Idle: the same 900 ms of wall with almost no CPU spent in it. The runtime
    // was not running; it was descheduled, or waiting on something outside the
    // process.
    log.warn.mockClear();
    clock += EVENT_LOOP_CHECK_MS + 700;
    cpuUserUs += 8_000;
    ticks[0]?.();
    expect(log.warn.mock.calls[0]?.[0]).toBe(blockedLine({ lagMs: 700, userMs: 8 }));
  });

  it("reports the CPU of the window it blocked in, not everything since the last block", () => {
    // Drained on every tick, warning or not, exactly like the two maps: a
    // counter read only when it warns describes the whole quiet stretch before
    // the block and reads as though the loop had been busy all along.
    takeBusiestLaneSinceLastRead();
    takeBusiestLoopHolderSinceLastRead();
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.(); // baseline

    // Two quiet windows that between them burn half a second of CPU.
    for (let i = 0; i < 2; i += 1) {
      clock += EVENT_LOOP_CHECK_MS;
      cpuUserUs += 250_000;
      ticks[0]?.();
    }
    expect(log.warn).not.toHaveBeenCalled();

    // The blocked window itself burned 30 ms. That is the number on the line.
    clock += EVENT_LOOP_CHECK_MS + 700;
    cpuUserUs += 30_000;
    ticks[0]?.();
    expect(log.warn.mock.calls[0]?.[0]).toBe(blockedLine({ lagMs: 700, userMs: 30 }));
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

describe("the late boot steps on a blocked line (#64)", () => {
  it("names the late steps open across a block the boot window does not annotate", () => {
    // The workspace watch's first walk runs after readiness, which is where the
    // 2026-10-14 tenant's 7 to 14 s blocks were, named by nothing.
    lateSteps.names = ["workspace-watch:initial-scan"];
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 700;
    ticks[0]?.();

    expect(log.warn).toHaveBeenCalledWith(
      blockedLine({ lagMs: 700, suspect: "; late boot steps open: workspace-watch:initial-scan" }),
    );
  });
});

describe("the steady-state profiler's clause (T-1480b818ebe6)", () => {
  it("is told every tick and carries only its own clause, last, on the blocked line", () => {
    steady.calls = [];
    steady.clause = "; steady cpu capture started for 30s (report to the private diagnostics directory)";
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 3200;
    ticks[0]?.();
    steady.clause = "";

    expect(steady.calls).toEqual([
      { lagMs: 0, blocked: false },
      { lagMs: 3200, blocked: true },
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      blockedLine({
        lagMs: 3200,
        suspect: "; steady cpu capture started for 30s (report to the private diagnostics directory)",
      }),
    );
  });
});

describe("the steady-state profiler's clock (review of #710)", () => {
  it("is handed the monotonic clock, never the wall clock", () => {
    // The profiler's hourly gate and cadence must not move when the wall clock steps: the monitor passes
    // performance.now(), not Date.now(). The two are scripted apart so a swap shows.
    steady.clocks = [];
    vi.spyOn(performance, "now").mockReturnValue(424_242);
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 3200;
    ticks[0]?.();

    expect(steady.clocks).toEqual([424_242, 424_242]);
    expect(steady.clocks).not.toContain(clock);
  });
});

describe("recentEventLoopBlocks (#64)", () => {
  function quietTicksUntil(done: () => boolean): void {
    while (!done()) {
      clock += EVENT_LOOP_CHECK_MS;
      ticks[0]?.();
    }
  }

  it("answers none while no monitor is running", () => {
    expect(recentEventLoopBlocks()).toEqual([]);
  });

  it("lists the blocks of the last 90 s, oldest first, and forgets older ones", () => {
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    expect(recentEventLoopBlocks(), "no block yet").toEqual([]);

    clock += EVENT_LOOP_CHECK_MS + 1_500;
    ticks[0]?.();
    const firstEndedAt = clock;
    clock += EVENT_LOOP_CHECK_MS + 700;
    ticks[0]?.();
    const laterEndedAt = clock;
    expect(recentEventLoopBlocks()).toEqual([
      { endedAtMs: firstEndedAt, lagMs: 1_500 },
      { endedAtMs: laterEndedAt, lagMs: 700 },
    ]);

    quietTicksUntil(() => clock - firstEndedAt > RECENT_BLOCK_WINDOW_MS);
    expect(recentEventLoopBlocks()).toEqual([{ endedAtMs: laterEndedAt, lagMs: 700 }]);

    quietTicksUntil(() => clock - laterEndedAt > RECENT_BLOCK_WINDOW_MS);
    expect(recentEventLoopBlocks()).toEqual([]);
  });

  it("counts a block still being paid for, before the tick that reports it", () => {
    // The stop path runs on the loop: a SIGTERM handler can run straight after
    // the block, ahead of the monitor's own tick.
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS;
    ticks[0]?.();
    clock += EVENT_LOOP_CHECK_MS + 12_000;

    expect(recentEventLoopBlocks()).toEqual([{ endedAtMs: clock, lagMs: 12_000 }]);
    ticks[0]?.();
    expect(recentEventLoopBlocks(), "reported once, not twice").toEqual([{ endedAtMs: clock, lagMs: 12_000 }]);
  });

  it("hands out copies, so a reader cannot rewrite the record", () => {
    startEventLoopMonitor(log);
    clock += EVENT_LOOP_CHECK_MS + 1_500;
    ticks[0]?.();
    const first = recentEventLoopBlocks();
    for (const block of first) {
      block.lagMs = 0;
    }
    first.length = 0;

    expect(recentEventLoopBlocks()).toEqual([{ endedAtMs: clock, lagMs: 1_500 }]);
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
