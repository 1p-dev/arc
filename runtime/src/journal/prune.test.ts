import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetMaintenanceRegistrationsForTest, registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { memoryJournal, seedRows } from "./journal.test-helpers.js";
import {
  JOURNAL_PRUNE_BATCH,
  JOURNAL_PRUNE_JOB_NAME,
  JOURNAL_PRUNE_MAX_BATCHES,
  JOURNAL_RECLAIM_MIN_FREE_PAGES,
  pruneJournal,
  startJournalPrune,
} from "./prune.js";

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
  it("stops after its batch allowance and leaves the rest for the next run", async () => {
    const { db, store } = overTheCap();
    expect(await pruneJournal({ store, maxEntries: CAP, batch: 20, maxBatches: 2 })).toMatchObject({
      removed: 40,
      complete: false,
    });
    expect(remaining(db).n).toBe(360);
  });

  it("takes at most 30,000 entries a run, so a backlog drains over several runs and never holds the queue for long", async () => {
    // A journal far over its cap, after an upgrade from a build that let it
    // grow, held the scheduler's one-task queue for 9.2 s in one run of 2,000
    // batches (re-check of the cap review, s8). The rest goes on the next run.
    const perRun = JOURNAL_PRUNE_MAX_BATCHES * JOURNAL_PRUNE_BATCH;
    expect(perRun).toBeLessThanOrEqual(30_000);
    const { db, store } = memoryJournal();
    seedRows(db, CAP + perRun + 1_000, (index) => ({ at: NOW - 10_000_000 + index }));
    expect(await pruneJournal({ store, maxEntries: CAP })).toMatchObject({ removed: perRun, complete: false });
    expect(await pruneJournal({ store, maxEntries: CAP })).toMatchObject({ removed: 1_000, complete: true });
    expect(remaining(db).n).toBe(CAP);
  });

  it("hands free pages back on a run that removed nothing, so they never wait for the next writes", async () => {
    // A run reclaims at most JOURNAL_RECLAIM_MAX_STEPS steps, so a big
    // backlog's last free pages are left to the runs after it, which may find
    // the journal at its cap with nothing to delete (re-check of the cap review).
    const reclaim = vi.fn(async () => 0);
    const store = {
      capBoundary: () => null,
      pruneBatch: vi.fn(async () => ({ deleted: 0 })),
      freePages: () => JOURNAL_RECLAIM_MIN_FREE_PAGES,
      reclaim,
    };
    expect(await pruneJournal({ store })).toMatchObject({ removed: 0, complete: true });
    expect(store.pruneBatch).not.toHaveBeenCalled();
    expect(reclaim).toHaveBeenCalled();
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
