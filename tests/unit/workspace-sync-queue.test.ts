import { afterEach, describe, expect, it } from "vitest";

import { enqueueSync, syncQueueStats } from "../../plugin/src/tools/workspace-sync-queue.js";

/**
 * The one place that bounds rclone transfers for the whole instance. Every sync
 * trigger goes through it (the event sink, "sync now", an attach-time initial
 * pass), so a burst cannot stack rclone jobs and exhaust the box, and two passes
 * over the same pair can never overlap and fight over bisync's lock files.
 *
 * The module had no test at all, and every property below is invisible to a
 * type-checker: the cap, the coalescing, the priority order and the same-key
 * exclusion are all emergent from one array and one set. Written before the move
 * so the same cases run on both sides of it.
 *
 * The tests drive the queue with deferreds rather than timers: nothing here
 * depends on wall-clock time, so nothing here needs to wait for it.
 */

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void };

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every already-scheduled microtask and I/O callback run. */
function settle(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(async () => {
  await settle();
  // The queue is module state shared by every case in this file: a case that
  // leaves work behind would silently change the next one's answers.
  expect(syncQueueStats()).toEqual({ running: 0, queued: 0 });
  delete process.env.WORKSPACE_SYNC_CONCURRENCY;
});

describe("one transfer at a time, across every workspace and caller", () => {
  it("runs the second key only when the first has finished", async () => {
    const started: string[] = [];
    const first = deferred();
    const second = deferred();

    const a = enqueueSync("mount-a", "scheduled", async () => {
      started.push("a");
      await first.promise;
      return "A";
    });
    const b = enqueueSync("mount-b", "scheduled", async () => {
      started.push("b");
      await second.promise;
      return "B";
    });

    await settle();
    expect(started).toEqual(["a"]);
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    first.resolve();
    await expect(a).resolves.toBe("A");
    await settle();
    expect(started).toEqual(["a", "b"]);

    second.resolve();
    await expect(b).resolves.toBe("B");
  });

  it("honours WORKSPACE_SYNC_CONCURRENCY, and still keeps one key to itself", async () => {
    process.env.WORKSPACE_SYNC_CONCURRENCY = "2";
    const started: string[] = [];
    const held = deferred();
    const other = deferred();

    const busy = enqueueSync("mount-busy", "scheduled", async () => {
      started.push("busy");
      await held.promise;
      return "busy";
    });
    await settle();

    // A second key fills the second slot; a second pass over the SAME key does
    // not, however free the queue is: concurrent bisyncs of one pair fight over
    // rclone's lock files.
    const sameKey = enqueueSync("mount-busy", "scheduled", async () => {
      started.push("busy-again");
      return "busy-again";
    });
    const otherKey = enqueueSync("mount-other", "scheduled", async () => {
      started.push("other");
      await other.promise;
      return "other";
    });

    await settle();
    expect(started).toEqual(["busy", "other"]);
    expect(syncQueueStats()).toEqual({ running: 2, queued: 1 });

    held.resolve();
    await expect(busy).resolves.toBe("busy");
    await expect(sameKey).resolves.toBe("busy-again");
    other.resolve();
    await expect(otherKey).resolves.toBe("other");
  });
});

describe("a queued pass is joined; a running one is followed", () => {
  it("coalesces requests that arrive while the key is still queued", async () => {
    const gate = deferred();
    let runs = 0;
    const blocker = enqueueSync("blocker", "scheduled", async () => {
      await gate.promise;
      return "blocker";
    });
    await settle();

    const first = enqueueSync("mount-x", "scheduled", async () => {
      runs += 1;
      return "one pass";
    });
    const joined = enqueueSync("mount-x", "scheduled", async () => {
      runs += 1;
      return "a second pass that must not happen";
    });
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    gate.resolve();
    await expect(blocker).resolves.toBe("blocker");
    await expect(first).resolves.toBe("one pass");
    await expect(joined).resolves.toBe("one pass");
    expect(runs).toBe(1);
  });

  it("queues a fresh pass for a request that arrives while the key is running", async () => {
    const gate = deferred();
    let runs = 0;

    const running = enqueueSync("mount-y", "scheduled", async () => {
      runs += 1;
      await gate.promise;
      return "first";
    });
    await settle();

    // Changes made DURING a sync still have to be picked up, so this one waits
    // rather than joining the pass that is already in flight.
    const followUp = enqueueSync("mount-y", "scheduled", async () => {
      runs += 1;
      return "second";
    });
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    gate.resolve();
    await expect(running).resolves.toBe("first");
    await expect(followUp).resolves.toBe("second");
    expect(runs).toBe(2);
  });
});

describe("a user waiting goes first, but not ahead of another user", () => {
  it("puts manual passes before queued scheduled ones, in arrival order", async () => {
    const gate = deferred();
    const order: string[] = [];
    const blocker = enqueueSync("blocker", "scheduled", async () => {
      await gate.promise;
    });
    await settle();

    const s1 = enqueueSync("s1", "scheduled", async () => {
      order.push("s1");
    });
    const s2 = enqueueSync("s2", "scheduled", async () => {
      order.push("s2");
    });
    const m1 = enqueueSync("m1", "manual", async () => {
      order.push("m1");
    });
    const m2 = enqueueSync("m2", "manual", async () => {
      order.push("m2");
    });

    gate.resolve();
    await Promise.all([blocker, s1, s2, m1, m2]);
    expect(order).toEqual(["m1", "m2", "s1", "s2"]);
  });

  it("promotes a queued scheduled pass when a user asks for the same mount", async () => {
    const gate = deferred();
    const order: string[] = [];
    const blocker = enqueueSync("blocker", "scheduled", async () => {
      await gate.promise;
    });
    await settle();

    const scheduled = enqueueSync("mount-z", "scheduled", async () => {
      order.push("mount-z");
      return "the queued pass";
    });
    const behind = enqueueSync("mount-w", "scheduled", async () => {
      order.push("mount-w");
      return "the later pass";
    });
    const promoted = enqueueSync("mount-z", "manual", async () => {
      order.push("never");
      return "a pass that must not be added";
    });

    gate.resolve();
    await Promise.all([blocker, scheduled, behind, promoted]);
    // The user's request joined the pass already queued and moved it up the
    // queue: one pass, run first, and both callers get its result.
    expect(order).toEqual(["mount-z", "mount-w"]);
    await expect(promoted).resolves.toBe("the queued pass");
  });
});

describe("a failure reaches everyone waiting on it and does not wedge the queue", () => {
  it("rejects the joined callers with the same error and keeps draining", async () => {
    const gate = deferred();
    const blocker = enqueueSync("blocker", "scheduled", async () => {
      await gate.promise;
    });
    await settle();

    const failing = enqueueSync("mount-boom", "scheduled", async () => {
      throw new Error("rclone exited 1");
    });
    const joined = enqueueSync("mount-boom", "scheduled", async () => "not reached");
    const after = enqueueSync("mount-after", "scheduled", async () => "still running");

    gate.resolve();
    await blocker;
    await expect(failing).rejects.toThrow("rclone exited 1");
    await expect(joined).rejects.toThrow("rclone exited 1");
    await expect(after).resolves.toBe("still running");
  });
});
