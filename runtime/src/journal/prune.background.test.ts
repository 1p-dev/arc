import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { ARC, arcServiceDeps, memoryJournal, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_PRUNE_INTERVAL_MS, JOURNAL_PRUNE_JOB_NAME, startJournalPrune } from "./prune.js";
import { appendJournalEntry } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * The prune runs in the background and nowhere else (Frank: "run it in
 * background with our tasking system"): the `journal-prune` task on the
 * gateway's maintenance scheduler (Admin > Background Tasks), every ten
 * minutes, one task at a time, and held by the operator's pause like any other
 * task there. No write prunes.
 */

const TEN_MINUTES = 10 * 60_000;
const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let gateway: MaintenanceScheduler | null = null;
let stopPrune: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-10T12:00:00Z"));
});

afterEach(() => {
  stopPrune?.();
  stopPrune = null;
  void gateway?.stop({ timeoutMs: 0 });
  gateway = null;
  vi.useRealTimers();
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
});

const count = (db: ReturnType<typeof memoryJournal>["db"]) =>
  (db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number }).n;

/** 40 entries over a cap of 25, with the prune on a running scheduler. */
function overTheCapOnTheScheduler() {
  const journal = memoryJournal();
  seedRows(journal.db, 40, (index) => ({ at: Date.now() - 40_000 + index * 1_000 }));
  stopPrune = startJournalPrune({ store: journal.store, maxEntries: 25 });
  gateway = startMaintenanceScheduler({ jobs: [], log: silent, acceptRegistrations: true });
  return journal;
}

describe("the journal prune in the background", () => {
  it("runs every ten minutes on the gateway's Background Tasks", () => {
    overTheCapOnTheScheduler();
    expect(JOURNAL_PRUNE_INTERVAL_MS).toBe(TEN_MINUTES);
    expect(gateway?.snapshot().jobs.find((job) => job.name === JOURNAL_PRUNE_JOB_NAME)).toMatchObject({
      intervalMs: TEN_MINUTES,
    });
  });

  it("brings a journal over its cap back to it on its next run", async () => {
    const { db } = overTheCapOnTheScheduler();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES - 1_000);
    expect(count(db)).toBe(40);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(count(db)).toBe(25);
  });

  it("leaves the journal alone while the operator has it paused", async () => {
    const { db } = overTheCapOnTheScheduler();
    expect(gateway?.tasks.pause(JOURNAL_PRUNE_JOB_NAME)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(3 * TEN_MINUTES);
    expect(count(db)).toBe(40);
  });

  it("never prunes on a write's path, however far over the cap the journal is", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, 40, (index) => ({ at: 1_000 + index }));
    const pruneBatch = vi.spyOn(store, "pruneBatch");
    const capBoundary = vi.spyOn(store, "capBoundary");
    const deps = arcServiceDeps(store, () => Date.now());
    for (let index = 0; index < 5; index += 1) {
      const result = await appendJournalEntry(
        {
          sessionKey: ARC.worker1.sessionKey,
          raw: {
            kind: "status",
            scale: "task",
            urgency: "routine",
            taskId: fixtureTask(),
            status: "active",
            note: `step ${index}`,
          },
          idemKey: null,
        },
        deps,
      );
      expect(result.ok).toBe(true);
    }
    expect(pruneBatch).not.toHaveBeenCalled();
    expect(capBoundary).not.toHaveBeenCalled();
    expect(count(db)).toBe(45);
  });
});
