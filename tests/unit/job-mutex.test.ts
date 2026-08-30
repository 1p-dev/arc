/**
 * The per-job mutex (chunk 19 pin, written before the module moves).
 *
 * `withJobLock` is the only thing standing between the read-modify-write shape
 * that every job tool follows (`listRuns` -> mutate -> `saveRuns`) and the
 * lost-update class it produces under concurrency. These pins hold the four
 * facts the callers depend on: work on one job is serialised, work on
 * different jobs is not, a thrower releases the lock instead of wedging the
 * job for the life of the process, and the queue is FIFO so a caller cannot be
 * starved. The last case is the bug itself: interleaved awaits over a shared
 * value, with and without the lock.
 */

import { describe, expect, it } from "vitest";

import { withJobLock } from "../../plugin/src/job-mutex.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("withJobLock", () => {
  it("serialises concurrent work on the same job", async () => {
    const trail: string[] = [];
    const body = (name: string) => async () => {
      trail.push(`${name}:enter`);
      await tick();
      trail.push(`${name}:exit`);
    };

    await Promise.all([
      withJobLock("job-a", body("first")),
      withJobLock("job-a", body("second")),
      withJobLock("job-a", body("third")),
    ]);

    expect(trail).toEqual([
      "first:enter",
      "first:exit",
      "second:enter",
      "second:exit",
      "third:enter",
      "third:exit",
    ]);
  });

  it("does not serialise work on different jobs", async () => {
    const trail: string[] = [];
    const body = (name: string) => async () => {
      trail.push(`${name}:enter`);
      await tick();
      trail.push(`${name}:exit`);
    };

    await Promise.all([withJobLock("job-a", body("a")), withJobLock("job-b", body("b"))]);

    // Both entered before either exited: the two jobs did not queue behind
    // each other. (The control for the previous case: if the lock were global
    // this would read a:enter, a:exit, b:enter, b:exit.)
    expect(trail.slice(0, 2).sort()).toEqual(["a:enter", "b:enter"]);
  });

  it("returns the body's value", async () => {
    await expect(withJobLock("job-value", async () => 42)).resolves.toBe(42);
  });

  it("releases the lock when the body throws, so the job is not wedged", async () => {
    await expect(
      withJobLock("job-throws", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // The next caller must not hang behind the failed holder.
    await expect(
      Promise.race([
        withJobLock("job-throws", async () => "after"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("wedged")), 500)),
      ]),
    ).resolves.toBe("after");
  });

  it("keeps a later waiter behind an earlier one even when the earlier one throws", async () => {
    const trail: string[] = [];
    const failing = withJobLock("job-order", async () => {
      trail.push("failing:enter");
      await tick();
      trail.push("failing:exit");
      throw new Error("nope");
    });
    const following = withJobLock("job-order", async () => {
      trail.push("following:enter");
    });

    await expect(failing).rejects.toThrow("nope");
    await following;
    expect(trail).toEqual(["failing:enter", "failing:exit", "following:enter"]);
  });

  it("prevents the lost update the read-modify-write shape produces", async () => {
    // The bug, without the lock: both callers read the same value, both write
    // back their own increment, one increment is lost.
    let unguarded = 0;
    const raceOne = async () => {
      const read = unguarded;
      await tick();
      unguarded = read + 1;
    };
    await Promise.all([raceOne(), raceOne()]);
    expect(unguarded).toBe(1); // the control: two writers, one increment survives

    let guarded = 0;
    const lockedOne = () =>
      withJobLock("job-rmw", async () => {
        const read = guarded;
        await tick();
        guarded = read + 1;
      });
    await Promise.all([lockedOne(), lockedOne()]);
    expect(guarded).toBe(2);
  });

  it("does not grow without bound: a settled job leaves no lock behind", async () => {
    for (let i = 0; i < 50; i += 1) {
      await withJobLock(`job-churn-${i}`, async () => undefined);
    }
    // Nothing observable to assert on the map itself (it is module-private by
    // design), so assert the property that matters: a fresh caller on a key
    // used 50 iterations ago still runs immediately.
    const started = Date.now();
    await withJobLock("job-churn-0", async () => undefined);
    expect(Date.now() - started).toBeLessThan(200);
  });
});
