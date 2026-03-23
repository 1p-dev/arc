import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export type Statement = {
  run: (...args: unknown[]) => { changes: number };
  get: (...args: unknown[]) => Record<string, unknown> | undefined;
  all: (...args: unknown[]) => Array<Record<string, unknown>>;
};

export type Database = {
  prepare: (sql: string) => Statement;
  exec: (sql: string) => void;
  close: () => void;
  pragma: (source: string) => unknown;
};

export function openDatabase(dbPath: string): Database {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const BetterSqlite3 = require("better-sqlite3") as new (
    path: string,
    options?: Record<string, unknown>,
  ) => Database;
  const db = new BetterSqlite3(dbPath);
  db.pragma("journal_mode = WAL");
  return db;
}

export function ensureTrackingTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_sync_runs (
      id TEXT PRIMARY KEY,
      run_type TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      processed_count INTEGER NOT NULL DEFAULT 0,
      upserted_count INTEGER NOT NULL DEFAULT 0,
      deleted_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      error_text TEXT
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS search_sync_cursors (
      source TEXT PRIMARY KEY,
      cursor_value TEXT,
      updated_at TEXT NOT NULL
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS search_documents (
      doc_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      scope_key TEXT,
      staleness_key TEXT,
      content_hash TEXT NOT NULL,
      source_updated_at TEXT,
      indexed_at TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_search_documents_type ON search_documents(type)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_search_documents_source_id ON search_documents(source_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_search_documents_scope_key ON search_documents(scope_key)`);
}
