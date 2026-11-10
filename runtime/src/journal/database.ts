import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { ensureJournalSchema } from "../player-one-db/journal-schema.js";
import { resolveJournalDbFilePath } from "../player-one-db/journal-store-path.js";
import { runSqliteWrite } from "../player-one-db/write-slot.js";

/**
 * The arc journal's own database, `<stateDir>/journal.db`.
 *
 * A file of its own rather than tables in 1p.db (Frank, 2026-11-10: "wherever
 * it's most efficient to put a huge table"), as sessions.db and
 * orchestration.db are:
 *
 *  - SQLite has one writer per file. Every session in an arc tree writes here
 *    every few minutes, and that stream never queues behind, or holds up, the
 *    chat catalogue, the session input queue or the history index in 1p.db.
 *  - It is the one big table that turns over: thirty days in, thirty days
 *    out. With `auto_vacuum = INCREMENTAL` the prune hands the freed pages
 *    back a bounded step at a time, which 1p.db could only do with a VACUUM
 *    of everything.
 *  - A full backup never copies it (the census leaves it), so its size never
 *    reaches a backup's snapshot of 1p.db, and a damaged journal is one file
 *    that can go without touching anything else.
 *
 * One connection per process, opened on first use. Writes go through the
 * write slot (`runJournalDbWrite`), so a competing writer is waited out on the
 * event loop's terms, never inside SQLite's busy wait.
 */

/** The busy wait a synchronous statement may spend; the write slot's budget for an asynchronous one. */
export const JOURNAL_DB_BUSY_TIMEOUT_MS = 5_000;

let database: DatabaseSync | null = null;
let pathOverride: string | null = null;

export function resolveJournalDbPath(): string {
  if (pathOverride) {
    return pathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return resolveJournalDbFilePath();
}

/** Open a journal database at `file` and bring its schema up to date. */
export function openJournalDb(file: string): DatabaseSync {
  const sqlite = requireNodeSqlite();
  const db = new sqlite.DatabaseSync(file);
  // A new file only, before WAL and the first table: it takes the write lock
  // on a file that exists, and SQLite ignores it once a table is there.
  if (Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) === 0) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`PRAGMA busy_timeout = ${JOURNAL_DB_BUSY_TIMEOUT_MS};`);
  ensureJournalSchema(db);
  return db;
}

export function getJournalDb(): DatabaseSync {
  if (database) {
    return database;
  }
  const file = resolveJournalDbPath();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  database = openJournalDb(file);
  return database;
}

/**
 * Run a write against journal.db without parking the event loop on another
 * writer's lock. `run` is retried after a busy failure, so it takes the write
 * lock as its first act (`BEGIN IMMEDIATE`, or a single statement).
 */
export function runJournalDbWrite<T>(run: () => T): Promise<T> {
  return runSqliteWrite({ db: getJournalDb(), busyTimeoutMs: JOURNAL_DB_BUSY_TIMEOUT_MS, run });
}

export function closeJournalDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
}

/** Test-only path override. Passing null restores the state-dir path. */
export function setJournalDbPathForTests(file: string | null): void {
  closeJournalDb();
  pathOverride = file;
}
