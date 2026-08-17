import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { beginRun, completeRun, markInterruptedRuns } from "../tracking.js";

const tempDirs = new Set<string>();

afterEach(() => {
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

describe("run visibility", () => {
  it("never prunes a still-running row, however much newer churn completes around it", () => {
    const db = makeDb();
    beginRun({ db, runId: "long-sweep", runType: "full", source: "all" });

    // The live failure mode: a long full sweep while scope/replace runs churn past the
    // 50-row retention (ai.host.example.com 2026-08-17, run 60c85088 vanished mid-run).
    for (let i = 0; i < 55; i++) {
      beginRun({ db, runId: `churn-${i}`, runType: "scope", source: "session" });
      completeRun({ db, runId: `churn-${i}`, status: "done", stats });
    }

    const sweep = db.prepare(
      "SELECT status FROM search_sync_runs WHERE id = 'long-sweep'",
    ).get();
    expect(sweep?.status).toBe("running");

    // Retention still applies to finished runs.
    const finished = db.prepare(
      "SELECT COUNT(*) AS n FROM search_sync_runs WHERE status != 'running'",
    ).get();
    expect(finished?.n).toBe(50);

    // And its completion records real counts instead of updating a deleted row.
    completeRun({ db, runId: "long-sweep", status: "failed", stats, errorText: "socket hang up" });
    const completed = db.prepare(
      "SELECT status, error_text FROM search_sync_runs WHERE id = 'long-sweep'",
    ).get();
    expect(completed).toMatchObject({ status: "failed", error_text: "socket hang up" });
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
