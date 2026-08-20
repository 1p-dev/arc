/**
 * Session-lane lifecycle pins (PLAN.md W6 scope per operator ruling 17;
 * the #481 family, hermetic).
 *
 * #481 on the live tenant: a message typed while a turn runs gets no
 * acknowledgement, waits invisibly (lane-wait=33547ms), and in the cancel case
 * the user's "forget it" queues BEHIND the very work it should stop, which then
 * runs 12m44s to completion. These tests pin the mechanics of that behaviour at
 * the seam where they live -- `src/process/command-queue.ts` -- with no model,
 * no gateway, and ~30ms tasks.
 *
 * Everything here is pins-current: the suite documents what the queue does
 * today so the #481 fix flips markers rather than rewrites tests. The sharpest
 * pin is L2: the queue's ONLY wait-observability hook (`onWait`) fires at
 * DEQUEUE time, so it is retrospective by construction -- during the wait the
 * caller cannot hear anything, which is the mechanical location of the silence
 * users experience. A queued-signal fix cannot be built on `onWait` as it
 * stands, and when one lands, L2 fails and says so.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  clearCommandLane,
  CommandLaneClearedError,
  enqueueCommandInLane,
  getQueueSize,
  setCommandLaneConcurrency,
} from "../../process/command-queue.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

    const first = enqueueCommandInLane(lane, async () => {
      events.push({ what: "first-start", at: Date.now() });
      await sleep(40);
      events.push({ what: "first-end", at: Date.now() });
    });
    await sleep(5); // first is running; now the user "types again"
    const second = enqueueCommandInLane(lane, async () => {
      events.push({ what: "second-start", at: Date.now() });
    });

    await Promise.all([first, second]);
    const order = events.map((e) => e.what);
    expect(order).toEqual(["first-start", "first-end", "second-start"]);
  });

  it("L2: the only wait signal fires at dequeue -- the wait itself is silent", async () => {
    const lane = freshLane("silent-wait");
    let onWaitAt: number | null = null;
    let onWaitMs: number | null = null;
    let firstEndAt: number | null = null;

    const first = enqueueCommandInLane(lane, async () => {
      await sleep(40);
      firstEndAt = Date.now();
    });
    await sleep(5);
    // warnAfterMs: 0 -- the wait "exceeds" the threshold immediately. If the
    // queue could signal during the wait, this is the configuration that would
    // make it do so.
    const second = enqueueCommandInLane(
      lane,
      async () => {},
      { warnAfterMs: 0, onWait: (waitedMs) => { onWaitAt = Date.now(); onWaitMs = waitedMs; } },
    );

    // Mid-wait: the follow-up is queued, its threshold long exceeded, and the
    // hook has NOT fired. This is the silence, pinned.
    await sleep(15);
    expect(getQueueSize(lane)).toBeGreaterThan(0);
    expect(onWaitAt).toBeNull();

    await Promise.all([first, second]);
    // The signal arrived -- but only at dequeue, i.e. when the wait was already
    // over. Retrospective by construction.
    expect(onWaitAt).not.toBeNull();
    expect(firstEndAt).not.toBeNull();
    expect(onWaitAt!).toBeGreaterThanOrEqual(firstEndAt!);
    expect(onWaitMs!).toBeGreaterThanOrEqual(30);
  });

  it("L3: abandoning the wait does not withdraw the work", async () => {
    const lane = freshLane("abandon");
    let followupRan = false;

    const first = enqueueCommandInLane(lane, () => sleep(40));
    await sleep(5);
    const second = enqueueCommandInLane(lane, async () => {
      followupRan = true;
    });

    // The caller gives up -- the S5 client timing out. Nothing in the queue
    // notices: there is no withdrawal path from the caller's side.
    const gaveUp = await Promise.race([second.then(() => false), sleep(10).then(() => true)]);
    expect(gaveUp).toBe(true);
    expect(followupRan).toBe(false);

    await first;
    await second; // the abandoned work runs anyway
    expect(followupRan).toBe(true);
  });

  it("L4: clearing the lane rejects QUEUED work but cannot stop the RUNNING turn", async () => {
    const lane = freshLane("clear");
    let firstCompleted = false;

    const first = enqueueCommandInLane(lane, async () => {
      await sleep(40);
      firstCompleted = true;
    });
    await sleep(5);
    const second = enqueueCommandInLane(lane, async () => {});

    // The one cancellation mechanism the queue offers.
    const removed = clearCommandLane(lane);
    expect(removed).toBe(1);
    await expect(second).rejects.toBeInstanceOf(CommandLaneClearedError);

    // And the running turn is untouched by it: clear splices the queue only.
    // A cancel arriving mid-turn can prevent QUEUED work, never in-flight work.
    await first;
    expect(firstCompleted).toBe(true);
  });
});
