import { afterEach, describe, expect, it } from "vitest";
import { __resetMaintenanceRegistrationsForTest, registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { memoryJournal, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_PRUNE_JOB_NAME, pruneJournal, startJournalPrune } from "./prune.js";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");

/** 400 entries a minute apart, the newest a minute old, one session: 100 over a cap of 300. */
const CAP = 300;
function overTheCap() {
  const journal = memoryJournal();
  seedRows(journal.db, 400, (index) => ({ at: NOW - (400 - index) * 60_000 }));
  return journal;
}

const remaining = (db: ReturnType<typeof memoryJournal>["db"]) =>
  db.prepare("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM journal_entries").get() as { n: number; oldest: number };

afterEach(() => {
  __resetMaintenanceRegistrationsForTest();
});

describe("the journal prune", () => {
  it("hands the pages it freed back to the file system", async () => {
    const { db, store } = memoryJournal();
    // One session: all but the newest go over a cap of one.
    seedRows(db, 3_000, (index) => ({ at: NOW - 3_000 + index, note: "x".repeat(800) }));
    const pages = () => (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    const before = pages();
    const result = await pruneJournal({ store, now: () => NOW, maxEntries: 1 });
    expect(result.removed).toBe(2_999);
    expect(result.reclaimedPages).toBeGreaterThan(0);
    expect(db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
    expect(pages()).toBeLessThan(before / 4);
  });

  it("stops after its batch allowance and leaves the rest for the next run", async () => {
    const { db, store } = overTheCap();
    expect(await pruneJournal({ store, now: () => NOW, maxEntries: CAP, batch: 20, maxBatches: 2 })).toMatchObject({
      removed: 40,
      complete: false,
    });
    expect(remaining(db).n).toBe(360);
  });

  it("a clock that is not a number removes nothing", async () => {
    const { db, store } = overTheCap();
    expect(await pruneJournal({ store, now: () => Number.NaN, maxEntries: CAP })).toEqual({
      removed: 0,
      boundary: null,
      complete: true,
      reclaimedPages: 0,
    });
    expect(remaining(db).n).toBe(400);
  });

  it("goes on the maintenance scheduler once, however often it is started, and comes off again", () => {
    const { store } = memoryJournal();
    const stop = startJournalPrune({ store });
    startJournalPrune({ store });
    const duplicate = {
      name: JOURNAL_PRUNE_JOB_NAME,
      label: "x",
      description: "x",
      intervalMs: DAY,
      run: () => undefined,
    };
    expect(() => registerMaintenanceJob(duplicate)).toThrow(/already registered/);
    stop();
    expect(() => registerMaintenanceJob(duplicate)()).not.toThrow();
  });
});
