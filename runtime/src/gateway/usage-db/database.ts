import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../../config/paths.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migrateUsageDb } from "./schema.js";

// Usage accounting lives in its own SQLite file, deliberately not in 1p.db.
//
// usage_events is the only unbounded append table the runtime owns: a busy
// proxy key writes orders of magnitude more rows than anything in the authority
// store, SQLite files never shrink without VACUUM, and retention pruning holds
// the write lock in batches. In its own file that churn contends with nothing;
// in 1p.db it would queue behind key auth, projects, engram and the queues,
// all of which are synchronous. Accounting is also best-effort by contract, so
// a corrupt or oversized usage.db must be capped or rebuilt without ever
// putting authority data at risk.
//
// The file is NOT disposable: usage_rollups is permanent spend history, so
// usage.db belongs in site backups alongside 1p.db.

let database: DatabaseSync | null = null;
let databasePathOverride: string | null = null;
let statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

export function resolveUsageDbPath(): string {
  if (databasePathOverride) {
    return databasePathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "usage.db");
}

export function getUsageDb(): DatabaseSync {
  if (database) {
    return database;
  }
  const file = resolveUsageDbPath();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const sqlite = requireNodeSqlite();
  database = new sqlite.DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA busy_timeout = 5000;");
  // NORMAL keeps WAL consistency while dropping an fsync from every commit.
  // Recording happens inline on the proxy hot path, so the default FULL would
  // stall a live call on disk for each write. The trade is that a host power
  // loss can lose the most recently committed events -- acceptable for a store
  // whose whole contract is best-effort accounting, and the same call
  // sessions-db.ts makes for its own per-message writes.
  database.exec("PRAGMA synchronous = NORMAL;");
  // No foreign keys in this schema, so the pragma 1p.db sets is not needed.
  migrateUsageDb(database);
  return database;
}

/**
 * Prepared-statement cache. Every write recompiles the same two statements
 * otherwise, once per proxy call, for the life of the runtime.
 */
export function usageStatement(sql: string): ReturnType<DatabaseSync["prepare"]> {
  const db = getUsageDb();
  let prepared = statements.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    statements.set(sql, prepared);
  }
  return prepared;
}

export function closeUsageDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
  // Statements belong to the closed handle and must never outlive it.
  statements = new Map();
}

/** Test-only path override. Passing null restores the normal state-dir path. */
export function setUsageDbPathForTests(file: string | null): void {
  closeUsageDb();
  databasePathOverride = file;
}
