/**
 * The window that names who held the event loop.
 *
 * The 196 lane shipped its burst case red with the block named by ELIMINATION:
 * one 873-1623 ms block per window, no lane behind it, not garbage collection,
 * not the lane drain. Nothing in the runtime could attribute synchronous work
 * outside the command queue, so the last suspect standing was reported as the
 * answer. These are the properties that instrument has to hold for the next
 * reading to be a measurement instead of a shortlist.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  holdLoopForMethods,
  recordLoopHolder,
  recordLoopHolderAround,
  takeBusiestLoopHolderSinceLastRead,
  takeLoopHoldersSinceLastRead,
} from "./loop-holders.js";

beforeEach(() => {
  takeBusiestLoopHolderSinceLastRead();
});

describe("loop holders", () => {
  it("says nothing when nothing held the loop", () => {
    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });

  it("sums repeat holds under one name and reports the busiest", () => {
    recordLoopHolder("session:agent:dev:main", 40);
    recordLoopHolder("system-entry:tail", 3);
    recordLoopHolder("session:agent:dev:main", 60);

    expect(takeBusiestLoopHolderSinceLastRead()).toEqual({
      name: "session:agent:dev:main",
      holds: 2,
      ms: 100,
    });
  });

  it("sums every holder, not only the busiest, and drains with it", () => {
    recordLoopHolder("sqlite:session-input:enqueue", 20);
    recordLoopHolder("system-entry:tail", 3);
    recordLoopHolder("sqlite:session-input:enqueue", 8);

    expect(takeLoopHoldersSinceLastRead()).toEqual({
      busiest: { name: "sqlite:session-input:enqueue", holds: 2, ms: 28 },
      totalMs: 31,
    });
    expect(takeLoopHoldersSinceLastRead()).toEqual({ busiest: null, totalMs: 0 });
  });

  it("drains on every read, so a window is the last window and not a running total", () => {
    // The monitor reads on every tick whether or not it warns. Without the
    // drain, a block would be attributed to a name that spent its time minutes
    // earlier -- worse than naming nobody, because it reads as an answer.
    recordLoopHolder("system-entry:whole-file:file_changed_under_read", 900);
    expect(takeBusiestLoopHolderSinceLastRead()?.ms).toBe(900);
    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });

  it("ignores a hold too short to have blocked anything", () => {
    // Every completed lane task and every instrumented synchronous section
    // reports, and most of them are instant. Keeping the zeros would grow the
    // map with names that can never win it.
    recordLoopHolder("instant", 0);
    recordLoopHolder("negative-clock-jump", -5);
    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });

  it("names a measured section after what it did, not only where it was", () => {
    // The whole diagnosis of the 196 residue is in the difference between two
    // outcomes of ONE call site, so the name is derived from the result.
    const outcome = recordLoopHolderAround(
      (result: { fellBack: boolean }) =>
        result.fellBack ? "system-entry:whole-file:header_not_current" : "system-entry:tail",
      () => {
        const until = Date.now() + 12;
        while (Date.now() < until) {
          // deliberately spinning, so the hold is real rather than scripted
        }
        return { fellBack: true };
      },
    );

    expect(outcome.fellBack).toBe(true);
    const busiest = takeBusiestLoopHolderSinceLastRead();
    expect(busiest?.name).toBe("system-entry:whole-file:header_not_current");
    expect(busiest?.holds).toBe(1);
    expect(busiest?.ms).toBeGreaterThanOrEqual(10);
  });
});

describe("holdLoopForMethods", () => {
  it("charges each wrapped call to its method, keeps this and the result, and leaves others alone", () => {
    const store = {
      rows: 3,
      count(this: { rows: number }): number {
        const until = Date.now() + 2;
        while (Date.now() < until) {
          // hold the loop for a measurable moment
        }
        return this.rows;
      },
      untouched: (): string => "same",
    };
    const original = store.untouched;
    holdLoopForMethods(store, "sqlite:test", ["count"]);
    expect(store.count()).toBe(3);
    expect(store.untouched).toBe(original);
    expect(takeBusiestLoopHolderSinceLastRead()).toMatchObject({ name: "sqlite:test:count", holds: 1 });
  });

  it("still records a call that throws, and rethrows it", () => {
    const store = {
      fail(): never {
        const until = Date.now() + 2;
        while (Date.now() < until) {
          // hold
        }
        throw new Error("SQLITE_BUSY");
      },
    };
    holdLoopForMethods(store, "sqlite:test", ["fail"]);
    expect(() => store.fail()).toThrow("SQLITE_BUSY");
    expect(takeBusiestLoopHolderSinceLastRead()?.name).toBe("sqlite:test:fail");
  });
});
