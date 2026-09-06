/**
 * A lane drains one task per macrotask, so N queued tasks are never charged to
 * the event loop as one block.
 *
 * THE READING THIS PINS. On the 0.3.196 tenant four turns queued behind a
 * 106-second turn on one session's lane were dequeued at 16:54:06.907, 09.496,
 * 11.454 and 15.497 -- four `lane wait exceeded` lines with `queueAhead`
 * counting 3 to 0 -- and the loop-lag monitor, whose interval is 200 ms, could
 * not run once between the first and the last: `[event-loop] blocked for
 * 11023ms`, which is 2589 + 1958 + 4043 + 2440. Five of 600 readiness probes
 * went over a second, three timed out outright, and the kubelet logged its own
 * probe failure on that pod.
 *
 * THE MECHANISM. `pump()` dequeues at the top of its loop and is called again
 * from the completion continuation of the task it just ran. A continuation is a
 * MICROTASK, and Node drains microtasks to exhaustion before it looks at timers
 * or I/O again, so the whole drain is one macrotask however many tasks it holds.
 *
 * Measured on the dev box before the fix: four tasks with a 300 ms synchronous
 * prefix each produced ONE 1201 ms block. That is the sum, to the millisecond,
 * and it is what these cases refuse.
 */

import { describe, expect, it } from "vitest";
import { clearCommandLane, enqueueCommandInLane, getQueueSize } from "./command-queue.js";

/** Occupy the loop for `ms`, the way a synchronous parse does. */
function spin(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // deliberately spinning
  }
}

/**
 * The worst gap between two timer callbacks, which is what the gateway's own
 * `[event-loop] blocked for Nms` line measures. A timer cannot even be
 * DISPATCHED while the loop is held, so this reads the block whether it was one
 * task or four run end to end.
 */
function startLagProbe(intervalMs = 20): { stop: () => { worstMs: number; ticks: number } } {
  let worstMs = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - intervalMs;
    if (lag > worstMs) {
      worstMs = lag;
    }
    ticks += 1;
    last = now;
  }, intervalMs);
  return {
    stop() {
      clearInterval(handle);
      return { worstMs, ticks };
    },
  };
}

function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const PREFIX_MS = 300;
const QUEUED_TASKS = 4;

describe("a lane draining queued work", () => {
  it("charges the loop for one task at a time, not for the whole queue", async () => {
    const lane = `session:drain-yield-${Date.now()}`;
    const probe = startLagProbe();
    try {
      // Let the probe establish a baseline, so a slow sample cannot be its own
      // start-up.
      await idle(100);

      const order: number[] = [];
      const tasks = Array.from({ length: QUEUED_TASKS }, (_, index) =>
        enqueueCommandInLane(lane, async () => {
          spin(PREFIX_MS);
          order.push(index);
          return index;
        }),
      );

      expect(await Promise.all(tasks)).toEqual([0, 1, 2, 3]);
      // Serialisation is exactly what it was: the yield changes WHEN the next
      // task starts, never which one.
      expect(order).toEqual([0, 1, 2, 3]);
      await idle(100);
    } finally {
      const { worstMs, ticks } = probe.stop();
      // A margin over one task's own prefix, because the fix bounds the block at
      // the worst SINGLE task and nothing here makes that task cheaper. The
      // number to fail on is the sum: four of these ran as one 1201 ms block
      // before the drain yielded.
      expect(ticks, "the probe ran").toBeGreaterThan(4);
      expect(worstMs, `worst loop block draining ${QUEUED_TASKS} x ${PREFIX_MS}ms`).toBeLessThan(PREFIX_MS * 2);
    }
  }, 60_000);

  it("still starts a task that can start at once on the caller's own macrotask", async () => {
    // The enqueue path must NOT be deferred. `onQueued` fires only for tasks
    // that genuinely wait, so a task deferred on its way to an idle lane would
    // make that signal a lie, and every caller that expects its work to have
    // begun by the time it yields would be wrong about it.
    const lane = `session:drain-immediate-${Date.now()}`;
    let started = false;
    const done = enqueueCommandInLane(lane, async () => {
      started = true;
      return "ok";
    });
    // Synchronously after enqueue, with no macrotask in between.
    expect(started, "an idle lane starts its task synchronously").toBe(true);
    expect(await done).toBe("ok");
  });

  it("drops queued work when the lane is cleared during the gap between two tasks", async () => {
    // The gap is a real window now, so the clear has to be honoured across it
    // rather than only between two synchronous dequeues.
    const lane = `session:drain-cleared-${Date.now()}`;
    const first = enqueueCommandInLane(lane, async () => {
      await idle(50);
      return "first";
    });
    const second = enqueueCommandInLane(lane, async () => "second");
    expect(getQueueSize(lane)).toBeGreaterThan(0);

    const cleared = clearCommandLane(lane);
    expect(cleared).toBe(1);
    await expect(second).rejects.toThrow(/cleared/i);
    expect(await first).toBe("first");
  }, 30_000);
});
