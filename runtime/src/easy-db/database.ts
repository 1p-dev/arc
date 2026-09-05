import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { migrateEasyDb } from "./schema.js";
import { runSqliteWrite } from "./write-slot.js";

let database: DatabaseSync | null = null;
let databasePathOverride: string | null = null;

export function resolveEasyDbPath(): string {
  if (databasePathOverride) {
    return databasePathOverride;
  }
  if (process.env.VITEST || process.env.EASY_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "easy.db");
}

export function getEasyDb(): DatabaseSync {
  if (database) {
    return database;
  }
  const file = resolveEasyDbPath();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const sqlite = requireNodeSqlite();
  database = new sqlite.DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(`PRAGMA busy_timeout = ${EASY_DB_BUSY_TIMEOUT_MS};`);
  migrateEasyDb(database);
  return database;
}

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before giving up. It is the floor for every synchronous writer
 * that cannot reach `runEasyDbWrite`, and it is a blocking wait: SQLite spins
 * it on the event-loop thread, so a contended statement stops the process for
 * as long as it lasts. See `write-slot.ts` for what that measured, and why an
 * `async` caller should not pay it.
 */
export const EASY_DB_BUSY_TIMEOUT_MS = 5_000;

/**
 * Run a write against `easy.db` without parking the event loop on a competing
 * writer's lock.
 *
 * `run` is retried after a busy failure, so it must take the write lock as its
 * first act (`BEGIN IMMEDIATE`, or a single statement) and must not have
 * written anything by the time it can fail busy.
 */
export function runEasyDbWrite<T>(run: () => T, opts?: { budgetMs?: number }): Promise<T> {
  return runSqliteWrite({
    db: getEasyDb(),
    busyTimeoutMs: EASY_DB_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run,
  });
}

export function closeEasyDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
}

/** Test-only path override. Passing null restores the normal state-dir path. */
export function setEasyDbPathForTests(file: string | null): void {
  closeEasyDb();
  databasePathOverride = file;
}
