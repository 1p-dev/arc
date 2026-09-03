import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { migrateEasyDb } from "./schema.js";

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
  database.exec("PRAGMA busy_timeout = 5000;");
  migrateEasyDb(database);
  return database;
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
