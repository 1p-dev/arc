import { afterEach, describe, expect, it } from "vitest";
import { __resetMaintenanceRegistrationsForTest, registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { memoryJournal, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_PRUNE_JOB_NAME, JOURNAL_RETENTION_MS, pruneJournal, startJournalPrune } from "./prune.js";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-10T12:00:00Z");

/** 10 entries a day for 40 days, the newest an hour old. */
function fortyDays() {
  const journal = memoryJournal();
  seedRows(journal.db, 400, (index) => ({ at: NOW - 3_600_000 - Math.floor(index / 10) * DAY - (index % 10) }));
  return journal;
}

const remaining = (db: ReturnType<typeof memoryJournal>["db"]) =>
  db.prepare("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM journal_entries").get() as { n: number; oldest: number };

afterEach(() => {
  __resetMaintenanceRegistrationsForTest();
});

describe("the journal prune", () => {
  it("removes what is older than thirty days, oldest first, and keeps the rest", async () => {
    const { db, store } = fortyDays();
    const result = await pruneJournal({ store, now: () => NOW, batch: 37 });
    expect(result).toMatchObject({ removed: 100, beforeMs: NOW - JOURNAL_RETENTION_MS, complete: true });
    const left = remaining(db);
    expect(left.n).toBe(300);
    expect(left.oldest).toBeGreaterThanOrEqual(NOW - JOURNAL_RETENTION_MS);
  });

  it("hands the pages it freed back to the file system", async () => {
    const { db, store } = memoryJournal();
    // Past the year's last-word horizon, so every one goes, the session's newest included.
    seedRows(db, 3_000, (index) => ({ at: NOW - 400 * DAY + index, note: "x".repeat(800) }));
    const pages = () => (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    const before = pages();
    const result = await pruneJournal({ store, now: () => NOW });
    expect(result.removed).toBe(3_000);
    expect(result.reclaimedPages).toBeGreaterThan(0);
    expect(db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
    expect(pages()).toBeLessThan(before / 4);
  });

  it("stops after its batch allowance and leaves the rest for the next run", async () => {
    const { db, store } = fortyDays();
    expect(await pruneJournal({ store, now: () => NOW, batch: 20, maxBatches: 2 })).toMatchObject({
      removed: 40,
      complete: false,
    });
    expect(remaining(db).n).toBe(360);
  });

  it.each([0, -DAY, Number.NaN, Number.POSITIVE_INFINITY])(
    "a retention of %s keeps the thirty-day default",
    async (retentionMs) => {
      const { db, store } = fortyDays();
      await pruneJournal({ store, now: () => NOW, retentionMs });
      expect(remaining(db).n).toBe(300);
    },
  );

  it("a clock that is not a number removes nothing", async () => {
    const { db, store } = fortyDays();
    expect(await pruneJournal({ store, now: () => Number.NaN })).toEqual({
      removed: 0,
      beforeMs: null,
      complete: false,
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
