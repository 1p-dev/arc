/**
 * Session-lane lifecycle pins (PLAN.md W6 scope per operator ruling 17;
 * the #481 family, hermetic).
 *
 * #481 on the live tenant: a message typed while a turn runs gets no
 * acknowledgement, waits invisibly (lane-wait=33547ms), and in the cancel case
 * the user's "forget it" queues BEHIND the very work it should stop, which then
 * runs 12m44s to completion. These tests pin the mechanics of that behaviour at
 * the seam where they live -- `src/process/command-queue.ts` -- with no model,
 * no runtime, and ~30ms tasks.
 *
 * L1/L3/L4 are pins-current: they document the queue as it stands. L2 was the
 * pins-current record of the #481 silence -- the only wait hook (`onWait`)
 * fires at DEQUEUE time, retrospective by construction -- and has FLIPPED, as
 * designed, now that the fix exists: it asserts the live half (`onQueued`
 * fires at enqueue, during the wait) while still pinning that `onWait` keeps
 * its retrospective semantics unchanged. L5-L7 assert the second half of the
 * fix: caller-scoped withdrawal via AbortSignal, which can remove QUEUED work
 * and deliberately cannot touch RUNNING work (that boundary is L4's truth and
 * it holds).
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  clearCommandLane,
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
  enqueueCommandInLane,
  // Queue-only, deliberately: getQueueSize counts the RUNNING task as well,
  // which reads as "still queued" in exactly the tests that assert withdrawal.
  getQueuedCommandCount,
  setCommandLaneConcurrency,
} from "../../process/command-queue.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createGate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Fresh lane per test: lane state is a process-global singleton. */
let laneSeq = 0;
function freshLane(tag: string): string {
  const lane = `session:whole-flow-l${laneSeq++}-${tag}`;
  setCommandLaneConcurrency(lane, 1); // a session serialises its turns
  return lane;
}

afterEach(() => {
  // Hygiene only; each test uses its own lane and drains it itself.
});

describe("session lane lifecycle (#481 mechanics, pins-current)", () => {
  it("L1: a second turn waits for the first and starts only after it ends", async () => {
    const lane = freshLane("serial");
    const events: Array<{ what: string; at: number }> = [];
    const firstStarted = createGate();
    const firstRelease = createGate();

    const first = enqueueCommandInLane(lane, async () => {
      events.push({ what: "first-start", at: Date.now() });
      firstStarted.open();
      await firstRelease.wait;
      events.push({ what: "first-end", at: Date.now() });
    });
    await firstStarted.wait; // first is running; now the user "types again"
    const second = enqueueCommandInLane(lane, async () => {
      events.push({ what: "second-start", at: Date.now() });
    });
    firstRelease.open();

    await Promise.all([first, second]);
    const order = events.map((e) => e.what);
    expect(order).toEqual(["first-start", "first-end", "second-start"]);
  });

  it("L2 (flipped): a queued turn gets a LIVE signal at enqueue; onWait stays retrospective", async () => {
    const lane = freshLane("live-signal");
    let onQueuedAt: number | null = null;
    let onQueuedInfo: { queuedAhead: number; activeCount: number } | null = null;
    let onWaitAt: number | null = null;
    let firstEndAt: number | null = null;
    const firstStarted = createGate();
    const firstRelease = createGate();

    const first = enqueueCommandInLane(lane, async () => {
      firstStarted.open();
      await firstRelease.wait;
      firstEndAt = Date.now();
    });
    await firstStarted.wait;
    const second = enqueueCommandInLane(lane, async () => {}, {
      warnAfterMs: 0,
      onWait: () => {
        onWaitAt = Date.now();
      },
      onQueued: (info) => {
        onQueuedAt = Date.now();
        onQueuedInfo = info;
      },
    });

    // The live half: the caller heard "you are queued" DURING the wait --
    // synchronously at enqueue, before the running turn ended. This was the
    // #481 silence, and this assertion is the pins-current L2 flipped.
    expect(onQueuedAt).not.toBeNull();
    expect(firstEndAt).toBeNull();
    expect(onQueuedInfo!.activeCount).toBeGreaterThanOrEqual(1);
    expect(onQueuedInfo!.queuedAhead).toBe(0);

    // The retrospective hook is UNCHANGED: still silent mid-wait while first is held open...
    await sleep(15);
    expect(onWaitAt).toBeNull();

    firstRelease.open();
    await Promise.all([first, second]);
    // ...and still fires only at dequeue.
    expect(onWaitAt).not.toBeNull();
    expect(onWaitAt!).toBeGreaterThanOrEqual(firstEndAt!);
  });

  it("L2c: the live signal says where the turn stands now, and nothing once it has left the queue", async () => {
    const lane = freshLane("live-position");
    let readPosition: (() => { queuedAhead: number; activeCount: number } | undefined) | undefined;
    const firstRelease = createGate();
    const secondStarted = createGate();
    const secondRelease = createGate();

    const first = enqueueCommandInLane(lane, () => firstRelease.wait);
    const second = enqueueCommandInLane(lane, async () => {
      secondStarted.open();
      await secondRelease.wait;
    });
    const third = enqueueCommandInLane(lane, async () => {}, {
      onQueued: (info) => {
        readPosition = info.current;
      },
    });

    expect(readPosition?.()).toEqual({ queuedAhead: 1, activeCount: 1 });
    firstRelease.open();
    await first;
    await secondStarted.wait;
    // The turn ahead of it started: one fewer ahead, still one running.
    expect(readPosition?.()).toEqual({ queuedAhead: 0, activeCount: 1 });
    secondRelease.open();
    await Promise.all([second, third]);
    expect(readPosition?.()).toBeUndefined();
  });

  it("L2b: a turn that starts immediately gets NO queued signal", async () => {
    const lane = freshLane("no-false-signal");
    let onQueuedFired = false;
    await enqueueCommandInLane(lane, async () => {}, {
      onQueued: () => {
        onQueuedFired = true;
      },
    });
    // An empty lane starts the task synchronously; a "you are queued" here
    // would be a false signal, the inverse defect of the silence.
    expect(onQueuedFired).toBe(false);
  });

  it("L3: abandoning the wait does not withdraw the work", async () => {
    const lane = freshLane("abandon");
    let followupRan = false;
    const firstStarted = createGate();
    const firstRelease = createGate();

    const first = enqueueCommandInLane(lane, async () => {
      firstStarted.open();
      await firstRelease.wait;
    });
    await firstStarted.wait;
    const second = enqueueCommandInLane(lane, async () => {
      followupRan = true;
    });

    // The caller gives up -- the S5 client timing out. Nothing in the queue
    // notices: there is no withdrawal path from the caller's side.
    const gaveUp = await Promise.race([second.then(() => false), sleep(10).then(() => true)]);
    expect(gaveUp).toBe(true);
    expect(followupRan).toBe(false);

    firstRelease.open();
    await first;
    await second; // the abandoned work runs anyway
    expect(followupRan).toBe(true);
  });

  it("L5: an aborted signal withdraws QUEUED work promptly, leaving the running turn alone", async () => {
    const lane = freshLane("withdraw");
    let followupRan = false;
    let firstCompleted = false;
    const firstStarted = createGate();
    const firstRelease = createGate();

    const first = enqueueCommandInLane(lane, async () => {
      firstStarted.open();
      await firstRelease.wait;
      firstCompleted = true;
    });
    await firstStarted.wait;
    const controller = new AbortController();
    const second = enqueueCommandInLane(
      lane,
      async () => {
        followupRan = true;
      },
      { signal: controller.signal },
    );

    controller.abort();
    // The withdrawal is LIVE: the rejection lands while the first turn is
    // still running, not after it -- the cancel no longer queues behind the
    // work it exists to stop.
    const rejectedAt = await second.then(
      () => {
        throw new Error("second should have been withdrawn");
      },
      (err) => {
        expect(err).toBeInstanceOf(CommandLaneWithdrawnError);
        return Date.now();
      },
    );
    expect(firstCompleted).toBe(false);
    expect(getQueuedCommandCount(lane)).toBe(0);

    firstRelease.open();
    await first;
    expect(firstCompleted).toBe(true);
    expect(followupRan).toBe(false); // withdrawn work never runs
    expect(rejectedAt).toBeLessThanOrEqual(Date.now());
  });

  it("L6: aborting after the task started is a no-op at the queue layer", async () => {
    const lane = freshLane("late-abort");
    const controller = new AbortController();
    const started = createGate();
    const release = createGate();
    let ran = false;
    const task = enqueueCommandInLane(
      lane,
      async () => {
        started.open();
        await release.wait;
        ran = true;
        return "done";
      },
      { signal: controller.signal },
    );
    await started.wait; // task is running
    controller.abort(); // in-flight work is the task's own concern (L4's boundary)
    release.open();
    await expect(task).resolves.toBe("done");
    expect(ran).toBe(true);
  });

  it("L7: a pre-aborted signal is refused at enqueue and never queues", async () => {
    const lane = freshLane("pre-aborted");
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    const task = enqueueCommandInLane(
      lane,
      async () => {
        ran = true;
      },
      { signal: controller.signal },
    );
    await expect(task).rejects.toBeInstanceOf(CommandLaneWithdrawnError);
    expect(ran).toBe(false);
    expect(getQueuedCommandCount(lane)).toBe(0);
  });

  it("L4: clearing the lane rejects QUEUED work but cannot stop the RUNNING turn", async () => {
    const lane = freshLane("clear");
    let firstCompleted = false;
    const firstStarted = createGate();
    const firstRelease = createGate();

    const first = enqueueCommandInLane(lane, async () => {
      firstStarted.open();
      await firstRelease.wait;
      firstCompleted = true;
    });
    await firstStarted.wait;
    const second = enqueueCommandInLane(lane, async () => {});

    // The one cancellation mechanism the queue offers.
    const removed = clearCommandLane(lane);
    expect(removed).toBe(1);
    await expect(second).rejects.toBeInstanceOf(CommandLaneClearedError);

    // And the running turn is untouched by it: clear splices the queue only.
    // A cancel arriving mid-turn can prevent QUEUED work, never in-flight work.
    firstRelease.open();
    await first;
    expect(firstCompleted).toBe(true);
  });
});
