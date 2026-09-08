/**
 * A lane's drain is bounded by a budget, so N queued tasks are never charged to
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
 * Measured on the dev box with the yield disabled: four tasks with a 300 ms
 * synchronous prefix each produced ONE 1202 ms block, and two hundred tasks of
 * 5 ms one 1002 ms block. Those are the sums, to the millisecond, and they are
 * what these cases refuse. With the budget the same two shapes measure 299 ms
 * and 51 ms, and the two cases that measure the fix's COST are unmoved: fifty
 * instant tasks drain in 0 ms against 1 ms, and the handover to the task behind
 * a budget-spending one is 0 ms either way.
 *
 * THE RULE, and why it is a budget rather than a test on one task. Yielding
 * after any task that had itself taken 50 ms leaves the same defect one grain
 * down: two hundred queued tasks of five milliseconds each are all under that
 * test and still drain as one block. So the lane accumulates what its drain has
 * spent since it last yielded and yields when that crosses the budget, which
 * bounds both shapes with one number. Cheap drains never reach it, keep their
 * synchronous pump, and pay no timer -- which is what keeps every lane carrying
 * small items, and every suite running on fake timers, exactly as it was.
 *
 * The cases below measure all of it: the long-task shape, the many-cheap-tasks
 * shape, the cost of a drain that stays under the budget, and the two latencies
 * a user could feel.
 */

import { writeSync as fsWriteSync } from "node:fs";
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
/** The shape the per-task test missed: a long queue of individually cheap work. */
const CHEAP_TASKS = 200;
const CHEAP_TASK_MS = 5;
/** Mirrors the queue's own budget; imported would export a knob nothing needs. */
const PUMP_YIELD_BUDGET_MS = 50;

/**
 * Written to fd 1 rather than through `console.log`, because vitest buffers a
 * file's console output and prints it only when the file FAILS. A margin that
 * appears only on a red run is not a margin anybody reads.
 */
function report(line: string): void {
  fsWriteSync(1, `${line}\n`);
}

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
      report(`[lane] ${QUEUED_TASKS} x ${PREFIX_MS}ms prefixes: worstLoopBlock=${worstMs}ms probeTicks=${ticks}`);
      // A margin over one task's own prefix, because the fix bounds the block at
      // the worst SINGLE task and nothing here makes that task cheaper. The
      // number to fail on is the sum: four of these ran as one 1201 ms block
      // before the drain yielded.
      expect(ticks, "the probe ran").toBeGreaterThan(4);
      expect(worstMs, `worst loop block draining ${QUEUED_TASKS} x ${PREFIX_MS}ms`).toBeLessThan(PREFIX_MS * 2);
    }
  }, 60_000);

  it("bounds a long queue of cheap tasks by the same budget", async () => {
    // The first build of this fix tested the task that had just finished -- "did
    // IT take 50 ms?" -- which leaves the defect open one grain down: 200 queued
    // tasks of 5 ms each are all under that test and still drain as one block of
    // a second.
    //
    // Measured on the dev box with the yield disabled: this shape drained as one
    // 1002 ms block, and the four-long-tasks shape above as one 1202 ms block.
    // With the budget they are 51 ms and 299 ms.
    //
    // The budget is on the DRAIN, so this shape is bounded by the same number as
    // the four-long-tasks shape above.
    const lane = `session:drain-cheap-${Date.now()}`;
    const probe = startLagProbe();
    try {
      await idle(100);
      const tasks = Array.from({ length: CHEAP_TASKS }, () =>
        enqueueCommandInLane(lane, async () => {
          spin(CHEAP_TASK_MS);
        }),
      );
      await Promise.all(tasks);
      await idle(100);
    } finally {
      const { worstMs, ticks } = probe.stop();
      report(`[lane] ${CHEAP_TASKS} x ${CHEAP_TASK_MS}ms: worstLoopBlock=${worstMs}ms probeTicks=${ticks}`);
      expect(ticks, "the probe ran").toBeGreaterThan(4);
      // The budget, plus the one task that straddles the boundary, plus room for
      // a shared box. The number to fail on is the whole queue's 1000 ms.
      expect(worstMs, `worst loop block draining ${CHEAP_TASKS} x ${CHEAP_TASK_MS}ms`).toBeLessThan(
        PUMP_YIELD_BUDGET_MS * 6,
      );
    }
  }, 60_000);

  it("costs a cheap drain nothing: it never reaches the budget, so it never takes a timer", async () => {
    // What the budget buys is that lanes carrying cheap items are untouched.
    // A handful of instant tasks drains synchronously, exactly as before, so no
    // lane pays a loop turn per item and nothing here starts depending on
    // `setTimeout` being real.
    const lane = `session:drain-instant-${Date.now()}`;
    const startedAt = Date.now();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) => enqueueCommandInLane(lane, async () => index)),
    );
    const elapsedMs = Date.now() - startedAt;
    report(`[lane] 50 instant tasks drained in ${elapsedMs}ms`);
    expect(results).toHaveLength(50);
    // 50 loop turns would be 50 ms or more of timer clamping alone; a
    // synchronous drain is single-digit.
    expect(elapsedMs, "50 instant tasks on one lane").toBeLessThan(50);
  }, 30_000);

  it("adds no latency to an interactive turn, and one loop turn to the turn behind it", async () => {
    // The two latencies a user can feel, measured rather than argued.
    const lane = `session:drain-latency-${Date.now()}`;

    // A turn arriving at an idle lane: the enqueue path is untouched, so the
    // task starts inside the caller's own macrotask.
    //
    // READ STRUCTURALLY, NOT ON A CLOCK. This reading was a wall-clock one
    // until the v0.3.210 release battery (run 34238233753), where it was the
    // only red in twenty-five lanes: `expected 2 to be less than or equal to
    // 1`. It measured `Date.now()` inside the task minus `Date.now()` before
    // the enqueue -- but both statements sit in ONE synchronous stretch,
    // because the task body runs on the caller's own stack inside
    // `enqueueCommandInLane` (drainLane -> pump -> entry.task()). So the
    // number counted millisecond boundaries crossed while the thread ran, was
    // descheduled, or sat in a GC pause; it never counted a scheduling turn.
    //
    // Which made it fragile AND blind at the same time. Fragile: on this Mac
    // under CPU contention that stretch measured 2, 3, 4, 5, 6, 7 and once 129
    // milliseconds, 32 reds in 40 runs -- and identically 32 in 40 at
    // `e7792d911^`, the control, whose command-queue is byte-identical. Blind:
    // a real hop cannot produce a 2. Defer the enqueue path by one macrotask
    // OR by one microtask and the task has not run at all when the assertion
    // executes, so the variable is still its initial `-1` -- and `-1` passes a
    // `<= 1` ceiling. The ceiling never guarded the thing it was named after.
    //
    // So the guard is a marker sequence, which has no clock in it and catches
    // a hop of EITHER grain: a microtask and a timer are queued before the
    // enqueue, and the task must still be the first of the three to run. A
    // pumped-through-a-promise enqueue loses to the microtask; a
    // `setTimeout`/`setImmediate` one loses to both. The latency itself is
    // still measured and still reported, because the number is worth reading;
    // it is simply no longer the thing that fails the run.
    const marks: string[] = [];
    queueMicrotask(() => marks.push("microtask"));
    setTimeout(() => marks.push("timer"), 0);
    let markedAhead: string[] = ["not started"];
    let firstStartedAfterMs = -1;
    const enqueuedAt = Date.now();
    const solo = enqueueCommandInLane(lane, async () => {
      markedAhead = [...marks];
      marks.push("task");
      firstStartedAfterMs = Date.now() - enqueuedAt;
    });
    report(`[lane] a turn arriving at an idle lane started after ${firstStartedAfterMs}ms`);
    expect(markedAhead, "a turn arriving at an idle lane starts at once, ahead of an already-queued microtask").toEqual(
      [],
    );
    expect(firstStartedAfterMs, "and it started at all, before the caller yielded").toBeGreaterThanOrEqual(0);
    await solo;

    // A turn queued behind one that spent the budget: it waits for the holder,
    // and then for one loop turn.
    let secondStartedAt = 0;
    let holderFinishedAt = 0;
    const holder = enqueueCommandInLane(lane, async () => {
      spin(PUMP_YIELD_BUDGET_MS + 100);
      holderFinishedAt = Date.now();
    });
    const behind = enqueueCommandInLane(lane, async () => {
      secondStartedAt = Date.now();
    });
    await Promise.all([holder, behind]);
    const handoverMs = secondStartedAt - holderFinishedAt;
    report(`[lane] handover to the next queued task: ${handoverMs}ms`);
    // A `setTimeout(0)` is clamped to about a millisecond. Against a turn that
    // has already waited for the one in front of it, this is not a cost anybody
    // can feel -- and it is the whole price of the fix.
    expect(handoverMs, "handover to the task behind a budget-spending one").toBeLessThan(50);
  }, 30_000);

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
