import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { ensureJournalSchema, JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { resolveJournalDbFilePath } from "../player-one-db/journal-store-path.js";
import { copyStoreBeforeMigration, readUserVersionSchema } from "../player-one-db/store-pre-migration-copy.js";
import { runSqliteWrite } from "../player-one-db/write-slot.js";
import { tagUntaggedJournalEntries } from "./project-backfill.js";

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
 *  - It is the one big table that turns over: it keeps its newest 100,000
 *    entries (`prune.ts`; about 110 MB for typical entries, which is not a
 *    bound) and lets the oldest go. With `auto_vacuum = INCREMENTAL`
 *    the prune hands the freed pages back a bounded step at a time, which
 *    1p.db could only do with a VACUUM of everything.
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

/**
 * The size a checkpoint truncates journal.db's write-ahead log back to. A WAL
 * keeps the largest size it ever reached unless told otherwise, so one busy
 * day's prune would leave the -wal file at its peak for good (review of lane
 * C, finding 10). 16 MiB covers a full prune run's batches between checkpoints.
 */
export const JOURNAL_DB_WAL_LIMIT_BYTES = 16 * 1024 * 1024;

const log = createSubsystemLogger("journal");

let database: DatabaseSync | null = null;
let pathOverride: string | null = null;
/** One line per run of failed opens, not one per call: every session journals every few minutes. */
let openFailureLogged = false;

export function resolveJournalDbPath(): string {
  if (pathOverride) {
    return pathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return resolveJournalDbFilePath();
}

/**
 * journal.db cannot be opened: corrupt, not a database, or out of reach. The
 * journal is unavailable and nothing else is (review of lane C, finding 9):
 * each journal call fails with this, the boot never opens the file, and the
 * next call tries again.
 */
export class JournalUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`The journal database could not be opened: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = "JournalUnavailableError";
  }
}

/** Open a journal database at `file` and bring its schema up to date. Closes the handle if it cannot. */
export function openJournalDb(file: string): DatabaseSync {
  const sqlite = requireNodeSqlite();
  const db = new sqlite.DatabaseSync(file);
  try {
    // A file this build would migrate is copied first, before anything writes
    // to it. A copy that cannot be made leaves the file unmigrated and the
    // journal unavailable (`JournalUnavailableError`), as any failed open does.
    copyStoreBeforeMigration({
      db,
      file,
      codeVersion: JOURNAL_DB_SCHEMA_VERSION,
      readStoredVersion: readUserVersionSchema,
    });
    // A new file only, before WAL and the first table: it takes the write lock
    // on a file that exists, and SQLite ignores it once a table is there.
    if (Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) === 0) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    }
    db.exec("PRAGMA journal_mode = WAL;");
    // As sessions.db and orchestration.db: in WAL mode NORMAL cannot corrupt
    // the file, and a commit no longer waits on an fsync on the event loop.
    // Measured on a prune batch of 100 entries: a median of 5.7 ms with FULL,
    // 1.2 ms with NORMAL. A power cut may lose the last few status lines.
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_DB_WAL_LIMIT_BYTES};`);
    db.exec(`PRAGMA busy_timeout = ${JOURNAL_DB_BUSY_TIMEOUT_MS};`);
    ensureJournalSchema(db);
    return db;
  } catch (error) {
    // The constructor opens lazily, so a file that is not a database fails on
    // the first statement with a live handle: close it, never leave it to GC.
    db.close();
    throw error;
  }
}

/** The process's journal connection, opened on first use. Throws `JournalUnavailableError` when it cannot be. */
export function getJournalDb(): DatabaseSync {
  if (database) {
    return database;
  }
  const file = resolveJournalDbPath();
  try {
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    database = openJournalDb(file);
  } catch (error) {
    if (!openFailureLogged) {
      openFailureLogged = true;
      log.warn(`evt=journal-db-unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw new JournalUnavailableError(error);
  }
  openFailureLogged = false;
  tagEntriesWithProjects(database);
  return database;
}

/**
 * Entries with no project are tagged once the file is open (`project-backfill.ts`).
 * A failure leaves them untagged and the journal working: the next open tries again.
 */
function tagEntriesWithProjects(db: DatabaseSync): void {
  try {
    const tagged = tagUntaggedJournalEntries(db);
    if (tagged > 0) {
      log.info(`evt=journal-entries-tagged-with-project entries=${tagged}`);
    }
  } catch (error) {
    log.warn(`evt=journal-entries-untagged: ${error instanceof Error ? error.message : String(error)}`);
  }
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
