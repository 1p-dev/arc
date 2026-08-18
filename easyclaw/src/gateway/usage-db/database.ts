import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { resolveStateDir } from "../../config/paths.js";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import { migrateUsageDb } from "./schema.js";

// Usage accounting lives in its own SQLite file, deliberately not in easy.db.
//
// usage_events is the only unbounded append table the gateway owns: a busy
// proxy key writes orders of magnitude more rows than anything in the authority
// store, SQLite files never shrink without VACUUM, and retention pruning holds
// the write lock in batches. In its own file that churn contends with nothing;
// in easy.db it would queue behind key auth, projects, engram and the queues,
// all of which are synchronous. Accounting is also best-effort by contract, so
// a corrupt or oversized usage.db must be capped or rebuilt without ever
// putting authority data at risk.
//
// The file is NOT disposable: usage_rollups is permanent spend history, so
// usage.db belongs in site backups alongside easy.db.

let database: DatabaseSync | null = null;
let databasePathOverride: string | null = null;

export function resolveUsageDbPath(): string {
  if (databasePathOverride) return databasePathOverride;
  if (process.env.VITEST || process.env.OPENCLAW_TEST_FAST === "1") return ":memory:";
  return path.join(resolveStateDir(), "usage.db");
}

export function getUsageDb(): DatabaseSync {
  if (database) return database;
  const file = resolveUsageDbPath();
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = requireNodeSqlite();
  database = new sqlite.DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA busy_timeout = 5000;");
  migrateUsageDb(database);
  return database;
}

export function closeUsageDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
}

/** Test-only path override. Passing null restores the normal state-dir path. */
export function setUsageDbPathForTests(file: string | null): void {
  closeUsageDb();
  databasePathOverride = file;
}
