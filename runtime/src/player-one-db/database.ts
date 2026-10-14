import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { migratePlayerOneDb } from "./schema.js";
import { runSqliteWrite } from "./write-slot.js";

let database: DatabaseSync | null = null;
let databasePathOverride: string | null = null;

export function resolvePlayerOneDbPath(): string {
  if (databasePathOverride) {
    return databasePathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "1p.db");
}

export function getPlayerOneDb(): DatabaseSync {
  if (database) {
    return database;
  }
  const file = resolvePlayerOneDbPath();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const sqlite = requireNodeSqlite();
  database = new sqlite.DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(`PRAGMA busy_timeout = ${PLAYER_ONE_DB_BUSY_TIMEOUT_MS};`);
  migratePlayerOneDb(database);
  return database;
}

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before giving up. It is the floor for every synchronous writer
 * that cannot reach `runPlayerOneDbWrite`, and it is a blocking wait: SQLite spins
 * it on the event-loop thread, so a contended statement stops the process for
 * as long as it lasts. See `write-slot.ts` for what that measured, and why an
 * `async` caller should not pay it.
 */
export const PLAYER_ONE_DB_BUSY_TIMEOUT_MS = 5_000;

/**
 * Run a write against `1p.db` without parking the event loop on a competing
 * writer's lock.
 *
 * `run` is retried after a busy failure, so it must take the write lock as its
 * first act (`BEGIN IMMEDIATE`, or a single statement) and must not have
 * written anything by the time it can fail busy.
 */
export function runPlayerOneDbWrite<T>(run: () => T, opts?: { budgetMs?: number }): Promise<T> {
  return runSqliteWrite({
    db: getPlayerOneDb(),
    busyTimeoutMs: PLAYER_ONE_DB_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run,
  });
}

export function closePlayerOneDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
}

/** Test-only path override. Passing null restores the normal state-dir path. */
export function setPlayerOneDbPathForTests(file: string | null): void {
  closePlayerOneDb();
  databasePathOverride = file;
}
