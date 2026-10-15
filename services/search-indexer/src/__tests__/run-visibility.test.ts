import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { beginRun, completeRun, markInterruptedRuns, recordRunProgress } from "../tracking.js";

const tempDirs = new Set<string>();

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

function makeDb(): Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-visibility-"));
  tempDirs.add(dir);
  const db = openDatabase(path.join(dir, "search.db"));
  ensureSchema(db);
  return db;
}

const stats = { processed: 1, upserted: 1, deleted: 0, errors: 0 };

/** Ids of the finished rows retention kept, newest run first. */
function finishedIds(db: Database): string[] {
  return db.prepare(
    "SELECT id FROM search_sync_runs WHERE status != 'running' ORDER BY rowid DESC",
  ).all().map((row) => String(row.id));
}

const T0 = new Date("2026-01-01T00:00:00.000Z");

/**
 * Freeze the clock. Every timestamp `tracking.ts` writes is `new Date().toISOString()`,
 * so a burst of runs on a real clock shares a millisecond ANYWAY and the retention
 * ordering key repeats; freezing makes that tie total instead of leaving it to how busy
 * the box is. It is the reproduction of the CI red, not a convenience: on a real clock
 * the same suite read 50 twice and 49 once in three runs of the same code.
 */
function freezeClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
}

describe("run visibility", () => {
  it("never prunes a still-running row, however much newer churn completes around it", () => {
    freezeClock();
    const db = makeDb();
    beginRun({ db, runId: "long-sweep", runType: "full", source: "all" });

    // The live failure mode: a long full sweep while scope/replace runs churn past the
    // 50-row retention (tenant-1a2b3c4e 2026-08-17, run 60c85088 vanished mid-run).
    for (let i = 0; i < 55; i++) {
      beginRun({ db, runId: `churn-${i}`, runType: "scope", source: "session" });
      completeRun({ db, runId: `churn-${i}`, status: "done", stats });
    }

    const sweep = db.prepare(
      "SELECT status FROM search_sync_runs WHERE id = 'long-sweep'",
    ).get();
    expect(sweep?.status).toBe("running");

    // Retention still applies to finished runs, and the running row does not spend one of
    // the fifty slots: this counted 49 whenever the sweep's `started_at` tied with the
    // earliest churn timestamps and SQLite happened to sort it into the keep-set.
    const finished = db.prepare(
      "SELECT COUNT(*) AS n FROM search_sync_runs WHERE status != 'running'",
    ).get();
    expect(finished?.n).toBe(50);

    // The boundary itself, not just its size: the fifty kept are the fifty NEWEST, and
    // the five oldest are the ones that went. Under the tie this read churn-0..churn-48
    // before the tiebreak -- retention was keeping the oldest and deleting the newest.
    const kept = finishedIds(db);
    expect(kept[0]).toBe("churn-54");
    expect(kept[kept.length - 1]).toBe("churn-5");
    expect(kept).not.toContain("churn-4");

    // And its completion records real counts instead of updating a deleted row. The sweep
    // is long, so it finishes after the churn rather than inside the tied millisecond --
    // freezing the clock through its own completion too would make it genuinely the oldest
    // finished row by every column the table has, which is not the case under test.
    vi.setSystemTime(new Date(T0.getTime() + 1));
    completeRun({ db, runId: "long-sweep", status: "failed", stats, errorText: "socket hang up" });
    const completed = db.prepare(
      "SELECT status, error_text FROM search_sync_runs WHERE id = 'long-sweep'",
    ).get();
    expect(completed).toMatchObject({ status: "failed", error_text: "socket hang up" });
  });

  it("keeps fifty finished runs while sweeps started after them are still in flight", () => {
    const db = makeDb();
    // Same defect without any tie: the sweeps begin LAST, so their `started_at` is the
    // newest key in the table and they sort into the keep-set outright. Two in flight
    // used to leave 48 finished rows; the window must not depend on how many are running.
    for (let i = 0; i < 55; i++) {
      beginRun({ db, runId: `churn-${i}`, runType: "scope", source: "session" });
      completeRun({ db, runId: `churn-${i}`, status: "done", stats });
    }
    beginRun({ db, runId: "sweep-a", runType: "full", source: "all" });
    beginRun({ db, runId: "sweep-b", runType: "replace", source: "session" });

    // One more completion to make retention run with both sweeps open.
    beginRun({ db, runId: "churn-55", runType: "scope", source: "session" });
    completeRun({ db, runId: "churn-55", status: "done", stats });

    const finished = db.prepare(
      "SELECT COUNT(*) AS n FROM search_sync_runs WHERE status != 'running'",
    ).get();
    expect(finished?.n).toBe(50);
    const running = db.prepare(
      "SELECT id FROM search_sync_runs WHERE status = 'running' ORDER BY id",
    ).all().map((row) => String(row.id));
    expect(running).toEqual(["sweep-a", "sweep-b"]);
  });

  it("publishes how many sessions a running sweep has held back, not only when it finishes", () => {
    const db = makeDb();
    beginRun({ db, runId: "sweep", runType: "full", source: "all" });

    recordRunProgress({ db, runId: "sweep", stats: { ...stats, heldBack: 2 } });

    const row = db.prepare(
      "SELECT status, processed_count, held_back_count, progress_at FROM search_sync_runs WHERE id = 'sweep'",
    ).get();
    expect(row).toMatchObject({ status: "running", processed_count: 1, held_back_count: 2 });
    expect(row?.progress_at).toEqual(expect.any(String));
  });

  it("re-creates the run row on completion if it is somehow gone", () => {
    const db = makeDb();
    completeRun({ db, runId: "ghost", status: "failed", stats, errorText: "boom" });
    const row = db.prepare(
      "SELECT status, error_text, finished_at FROM search_sync_runs WHERE id = 'ghost'",
    ).get();
    expect(row).toMatchObject({ status: "failed", error_text: "boom" });
    expect(row?.finished_at).toBeTruthy();
  });

  it("marks runs orphaned by a dead process as failed at startup", () => {
    const db = makeDb();
    beginRun({ db, runId: "orphan", runType: "full", source: "all" });
    beginRun({ db, runId: "orphan-2", runType: "scope", source: "session" });

    expect(markInterruptedRuns(db)).toBe(2);

    const rows = db.prepare(
      "SELECT id, status, error_text FROM search_sync_runs ORDER BY id",
    ).all();
    expect(rows).toEqual([
      expect.objectContaining({ id: "orphan", status: "failed", error_text: "interrupted: indexer restarted mid-run" }),
      expect.objectContaining({ id: "orphan-2", status: "failed", error_text: "interrupted: indexer restarted mid-run" }),
    ]);
    expect(markInterruptedRuns(db)).toBe(0);
  });
});
