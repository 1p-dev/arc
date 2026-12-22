import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureJournalSchema, JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { openJournalDb } from "./database.js";
import {
  countSessionJournalTasks,
  markStaleWaitsFlagged,
  readAgedSessionOrTaskWaits,
  readOpenSessionWaits,
} from "./open-waits.js";

/**
 * Indexed journal queries for stale session/task waits and per-session distinct task counts
 * (T-1202-runtime-flags-stale-waits-and-overloaded-workers): proves schema v9 additive upgrade,
 * CASCADE cleanup, indexed query plans with no table scan, and exact age/latest/dedupe bounds.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 2, 20, 0, 0);

let dir = "";
let dbPath = "";
let db: DatabaseSync;

function insertRow(params: {
  at: number;
  sessionKey: string;
  who?: string;
  managerKey?: string | null;
  rootKey?: string;
  status: string;
  taskId?: string | null;
  project?: string | null;
  note?: string;
  headline?: string | null;
  waitKind?: string | null;
  waitRef?: string | null;
  runtime?: number;
}): number {
  const result = db
    .prepare(
      `INSERT INTO journal_entries
         (at, who, session_key, manager_key, root_key, status, task_id, project, note, headline, wait_kind, wait_ref, runtime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.at,
      params.who ?? params.sessionKey,
      params.sessionKey,
      params.managerKey ?? "agent:arc-manager:subagent:lead",
      params.rootKey ?? "agent:main:aa:root",
      params.status,
      params.taskId === undefined ? "T-1" : params.taskId,
      params.project === undefined ? "proj-1" : params.project,
      params.note ?? "waiting on target",
      params.headline === undefined ? "Waiting on coder" : params.headline,
      params.waitKind ?? null,
      params.waitRef ?? null,
      params.runtime ?? 0,
    );
  return Number(result.lastInsertRowid);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-stale-waits-"));
  dbPath = path.join(dir, "journal.db");
  db = openJournalDb(dbPath);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("journal.db schema v9 and stale-wait indexing", () => {
  it("bumps schema to at least v9, creates journal_stale_wait_flags additively, and cascades deletes", () => {
    expect(JOURNAL_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    const v8Path = path.join(dir, "v8.db");
    const v8 = new DatabaseSync(v8Path);
    ensureJournalSchema(v8);
    // Simulate a v8 database without journal_stale_wait_flags
    v8.exec("DROP TABLE IF EXISTS journal_stale_wait_flags; PRAGMA user_version = 8;");
    v8.close();

    const upgraded = openJournalDb(v8Path);
    try {
      expect(upgraded.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
      const table = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'journal_stale_wait_flags'")
        .get();
      expect(table).toEqual({ name: "journal_stale_wait_flags" });
    } finally {
      upgraded.close();
    }

    const id = insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w1",
      status: "waiting",
      taskId: "T-cascade",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    markStaleWaitsFlagged(db, { entries: [{ entryId: id, sessionKey: "agent:agy-pc:acp:w1" }], at: NOW });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_stale_wait_flags WHERE entry_id = ?").get(id)).toEqual({
      n: 1,
    });
    db.prepare("DELETE FROM journal_entries WHERE id = ?").run(id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_stale_wait_flags WHERE entry_id = ?").get(id)).toEqual({
      n: 0,
    });
  });

  it("uses idx_journal_entries_status for aged waits and idx_journal_entries_session for task counts (no full table scan)", () => {
    const waitPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT e.id, e.at, e.who, e.session_key, e.manager_key, e.root_key, e.task_id, e.project, e.status, e.note, e.headline, e.wait_kind, e.wait_ref
           FROM journal_entries e INDEXED BY idx_journal_entries_status
           LEFT JOIN journal_stale_wait_flags f ON f.entry_id = e.id
          WHERE e.status = 'waiting'
            AND e.at >= ? AND e.at <= ?
            AND e.runtime = 0
            AND e.wait_kind IN ('session', 'task')
            AND e.task_id IS NOT NULL
            AND f.entry_id IS NULL
          ORDER BY e.at DESC, e.id DESC
          LIMIT 200`,
      )
      .all(NOW - 7 * DAY, NOW - 4 * HOUR) as Array<{ detail: string }>;
    const waitText = waitPlan.map((row) => row.detail).join(" | ");
    expect(waitText).toContain("idx_journal_entries_status");
    expect(waitText).not.toMatch(/\bSCAN\s+journal_entries\b/i);

    const taskPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, task_id, project, status
           FROM journal_entries INDEXED BY idx_journal_entries_session
          WHERE session_key = ? AND runtime = 0 AND task_id IS NOT NULL
          ORDER BY at DESC, id DESC
          LIMIT 500`,
      )
      .all("agent:agy-pc:acp:w1") as Array<{ detail: string }>;
    const taskText = taskPlan.map((row) => row.detail).join(" | ");
    expect(taskText).toContain("idx_journal_entries_session");
    expect(taskText).not.toMatch(/\bSCAN\s+journal_entries\b/i);
  });

  it("finds aged open session/task waits between minAgeMs and maxAgeMs, skipping other kinds, closed tasks, and already-flagged entries", () => {
    const staleSession = insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w1",
      status: "waiting",
      taskId: "T-stale-session",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    const staleTaskBlocked = insertRow({
      at: NOW - 6 * HOUR,
      sessionKey: "agent:agy-pc:acp:w2",
      status: "blocked",
      taskId: "T-stale-task",
      waitKind: "task",
      waitRef: "T-other",
    });
    // Fresh (< 4h): skipped at NOW, then becomes eligible once clock advances +5h
    const fresh = insertRow({
      at: NOW - 2 * HOUR,
      sessionKey: "agent:agy-pc:acp:w3",
      status: "waiting",
      taskId: "T-fresh",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    // Too old (> 7d): skipped
    insertRow({
      at: NOW - 8 * DAY,
      sessionKey: "agent:agy-pc:acp:w4",
      status: "waiting",
      taskId: "T-ancient",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    // Time / report / unnamed waits: skipped by this query
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w5",
      status: "waiting",
      taskId: "T-time",
      waitKind: "time",
      waitRef: new Date(NOW + HOUR).toISOString(),
    });
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w5",
      status: "waiting",
      taskId: "T-report",
      waitKind: "report",
      waitRef: "steady-block",
    });
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w5",
      status: "waiting",
      taskId: "T-unnamed",
      waitKind: null,
      waitRef: null,
    });
    // Closed by a later entry (by another writer): skipped
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:agy-pc:acp:w6",
      status: "waiting",
      taskId: "T-closed",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    insertRow({
      at: NOW - HOUR,
      sessionKey: "agent:arc-manager:subagent:lead",
      status: "completed",
      taskId: "T-closed",
    });

    const first = readAgedSessionOrTaskWaits(db, {
      nowMs: NOW,
      minAgeMs: 4 * HOUR,
      maxAgeMs: 7 * DAY,
      limit: 50,
    });
    expect(first.map((row) => row.entryId)).toEqual([staleSession, staleTaskBlocked]);

    // Marking suppresses the entry; a new aged entry on the same task is eligible again after 4h.
    markStaleWaitsFlagged(db, {
      entries: first.map((row) => ({ entryId: row.entryId, sessionKey: row.sessionKey })),
      at: NOW,
    });
    const afterMark = readAgedSessionOrTaskWaits(db, {
      nowMs: NOW,
      minAgeMs: 4 * HOUR,
      maxAgeMs: 7 * DAY,
      limit: 50,
    });
    expect(afterMark).toEqual([]);

    const rewritten = insertRow({
      at: NOW + 1000,
      sessionKey: "agent:agy-pc:acp:w1",
      status: "waiting",
      taskId: "T-stale-session",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    expect(
      readAgedSessionOrTaskWaits(db, {
        nowMs: NOW + 5 * HOUR,
        minAgeMs: 4 * HOUR,
        maxAgeMs: 7 * DAY,
        limit: 50,
      }).map((row) => row.entryId),
    ).toEqual([rewritten, fresh]);
  });

  it("counts only open non-runtime tasks (active, waiting, blocked) for a single session (5 ever, 1 open)", () => {
    const worker = "agent:agy-pc:acp:w-count";
    // 5 tasks ever for this worker: 3 closed by itself, 1 closed by its manager, 1 still open.
    insertRow({ at: NOW - 6 * HOUR, sessionKey: worker, status: "active", taskId: "T-1" });
    insertRow({ at: NOW - 5 * HOUR, sessionKey: worker, status: "completed", taskId: "T-1" });
    insertRow({ at: NOW - 5 * HOUR, sessionKey: worker, status: "active", taskId: "T-2" });
    insertRow({ at: NOW - 4 * HOUR, sessionKey: worker, status: "stopped", taskId: "T-2" });
    insertRow({ at: NOW - 4 * HOUR, sessionKey: worker, status: "active", taskId: "T-3" });
    insertRow({ at: NOW - 3 * HOUR, sessionKey: worker, status: "failed", taskId: "T-3" });
    insertRow({ at: NOW - 3 * HOUR, sessionKey: worker, status: "waiting", taskId: "T-4" });
    insertRow({
      at: NOW - 2 * HOUR,
      sessionKey: "agent:arc-manager:subagent:lead",
      status: "completed",
      taskId: "T-4",
    });
    insertRow({ at: NOW - 2 * HOUR, sessionKey: worker, status: "active", taskId: "T-5" });
    insertRow({ at: NOW - HOUR, sessionKey: worker, status: "active", taskId: null, runtime: 1 });
    insertRow({ at: NOW - HOUR, sessionKey: "agent:agy-pc:acp:other", status: "active", taskId: "T-other" });

    expect(countSessionJournalTasks(db, worker)).toBe(1);
    expect(countSessionJournalTasks(db, "agent:agy-pc:acp:unknown")).toBe(0);

    // Opening two more tasks (waiting + blocked) brings open count to 3.
    insertRow({ at: NOW - 30 * 60_000, sessionKey: worker, status: "waiting", taskId: "T-6" });
    insertRow({ at: NOW - 15 * 60_000, sessionKey: worker, status: "blocked", taskId: "T-7" });
    expect(countSessionJournalTasks(db, worker)).toBe(3);
  });

  it("reads only each task's latest entry when row A is superseded by row B (waiting, active, or completed), even on clock step-back", () => {
    const worker = "agent:agy-pc:acp:w-latest";
    // Waiting row A (>4h) superseded by newer active row B -> nothing returned.
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-to-active",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    insertRow({ at: NOW - 10_000, sessionKey: worker, status: "active", taskId: "T-to-active" });

    // Waiting row A (>4h) superseded by newer completed row B -> nothing returned.
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-to-completed",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    insertRow({ at: NOW - 10_000, sessionKey: worker, status: "completed", taskId: "T-to-completed" });

    // Waiting row A (>4h) superseded by fresh waiting row B (<4h) -> nothing returned.
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-to-fresh-wait",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    insertRow({
      at: NOW - HOUR,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-to-fresh-wait",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c2",
    });

    // Waiting row A (>4h) superseded by newer aged waiting row B whose clock stepped back -> ONLY B returned.
    insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-clock-step",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c1",
    });
    const newerAgedB = insertRow({
      at: NOW - 5 * HOUR - 5_000,
      sessionKey: worker,
      status: "waiting",
      taskId: "T-clock-step",
      waitKind: "session",
      waitRef: "agent:arc-coder:acp:c2",
    });

    const found = readAgedSessionOrTaskWaits(db, {
      nowMs: NOW,
      minAgeMs: 4 * HOUR,
      maxAgeMs: 7 * DAY,
      limit: 50,
    });
    expect(found.map((row) => [row.entryId, row.taskId, row.waitsOn.ref])).toEqual([
      [newerAgedB, "T-clock-step", "agent:arc-coder:acp:c2"],
    ]);
  });
});

describe("open session waits for the boot re-check", () => {
  const CODER = "agent:arc-coder:acp:c1";

  it("finds open session waits of the last maxAgeMs, flagged ones too, skipping task waits, closed tasks and runtime rows", () => {
    const open = insertRow({
      at: NOW - HOUR,
      sessionKey: "agent:a:subagent:l1",
      status: "waiting",
      taskId: "T-open",
      waitKind: "session",
      waitRef: CODER,
    });
    const blocked = insertRow({
      at: NOW - 2 * HOUR,
      sessionKey: "agent:a:subagent:l2",
      status: "blocked",
      taskId: "T-blocked",
      waitKind: "session",
      waitRef: CODER,
    });
    const flagged = insertRow({
      at: NOW - 5 * HOUR,
      sessionKey: "agent:a:subagent:l3",
      status: "waiting",
      taskId: "T-flagged",
      waitKind: "session",
      waitRef: CODER,
    });
    markStaleWaitsFlagged(db, { entries: [{ entryId: flagged, sessionKey: "agent:a:subagent:l3" }], at: NOW });
    insertRow({
      at: NOW - HOUR,
      sessionKey: "agent:a:subagent:l4",
      status: "waiting",
      taskId: "T-task-kind",
      waitKind: "task",
      waitRef: "T-x",
    });
    insertRow({
      at: NOW - 3 * HOUR,
      sessionKey: "agent:a:subagent:l5",
      status: "waiting",
      taskId: "T-closed",
      waitKind: "session",
      waitRef: CODER,
    });
    insertRow({ at: NOW - 2 * HOUR, sessionKey: "agent:a:subagent:l5", status: "completed", taskId: "T-closed" });
    insertRow({
      at: NOW - 8 * DAY,
      sessionKey: "agent:a:subagent:l6",
      status: "waiting",
      taskId: "T-old",
      waitKind: "session",
      waitRef: CODER,
    });
    insertRow({
      at: NOW - HOUR,
      sessionKey: "agent:a:subagent:l7",
      status: "waiting",
      taskId: "T-runtime",
      waitKind: "session",
      waitRef: CODER,
      runtime: 1,
    });

    const waits = readOpenSessionWaits(db, { nowMs: NOW, maxAgeMs: 7 * DAY, limit: 200 });

    expect(waits.map((wait) => wait.entryId)).toEqual([open, blocked, flagged]);
    expect(waits[0]).toEqual({ entryId: open, at: NOW - HOUR, sessionKey: "agent:a:subagent:l1", ref: CODER });
  });

  it("returns at most limit waits, newest first, and nothing for a limit of 0", () => {
    for (let i = 0; i < 5; i += 1) {
      insertRow({
        at: NOW - (i + 1) * HOUR,
        sessionKey: `agent:a:subagent:w${i}`,
        status: "waiting",
        taskId: `T-${i}`,
        waitKind: "session",
        waitRef: CODER,
      });
    }
    const waits = readOpenSessionWaits(db, { nowMs: NOW, maxAgeMs: 7 * DAY, limit: 3 });
    expect(waits.map((wait) => wait.sessionKey)).toEqual([
      "agent:a:subagent:w0",
      "agent:a:subagent:w1",
      "agent:a:subagent:w2",
    ]);
    expect(readOpenSessionWaits(db, { nowMs: NOW, maxAgeMs: 7 * DAY, limit: 0 })).toEqual([]);
  });

  it("seeks idx_journal_entries_status, never scanning journal_entries", () => {
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, at, session_key, task_id, project, wait_ref
           FROM journal_entries INDEXED BY idx_journal_entries_status
          WHERE status = ? AND at >= ? AND runtime = 0 AND wait_kind = 'session' AND wait_ref IS NOT NULL
            AND task_id IS NOT NULL
          ORDER BY at DESC, id DESC
          LIMIT ?`,
      )
      .all("waiting", NOW - 7 * DAY, 200) as Array<{ detail: string }>;
    const text = plan.map((row) => row.detail).join(" | ");
    expect(text).toContain("idx_journal_entries_status");
    expect(text).not.toMatch(/\bSCAN\s+journal_entries\b/i);
  });
});
