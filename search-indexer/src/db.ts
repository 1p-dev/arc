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
  db.pragma("synchronous = NORMAL");
  return db;
}

export function ensureSchema(db: Database): void {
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

  // Check if schema needs migration (old schema had doc_id as PRIMARY KEY, no title column)
  const hasTitle = (db.pragma("table_info(search_documents)") as Array<{ name: string }>)
    .some((col) => col.name === "title");

  if (!hasTitle) {
    // Migrate: rename old table, create new one, copy tracking data
    const hasOldTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_documents'",
    ).get();

    if (hasOldTable) {
      db.exec("ALTER TABLE search_documents RENAME TO _search_documents_old");
    }

    createDocumentsTable(db);

    if (hasOldTable) {
      db.exec(`
        INSERT INTO search_documents (doc_id, type, source_id, scope_key, staleness_key,
          content_hash, source_updated_at, indexed_at, status, last_error)
        SELECT doc_id, type, source_id, scope_key, staleness_key,
          content_hash, source_updated_at, indexed_at, status, last_error
        FROM _search_documents_old
      `);
      db.exec("DROP TABLE _search_documents_old");
    }
  } else {
    createDocumentsTable(db);
  }

  // FTS5 virtual table (external content -- no data duplication).
  // Check existence before CREATE so we know whether to do the initial rebuild.
  const ftsAlreadyExisted = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_fts'",
  ).get() !== undefined;

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      title, body, session_title, workspace_path, message_role, tags,
      content='search_documents', content_rowid='rowid',
      tokenize='porter unicode61'
    )
  `);

  // Triggers to keep FTS in sync with the content table
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS search_fts_ai AFTER INSERT ON search_documents BEGIN
      INSERT INTO search_fts(rowid, title, body, session_title, workspace_path, message_role, tags)
      VALUES (new.rowid, new.title, new.body, new.session_title, new.workspace_path, new.message_role, new.tags);
    END
  `);

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS search_fts_ad AFTER DELETE ON search_documents BEGIN
      INSERT INTO search_fts(search_fts, rowid, title, body, session_title, workspace_path, message_role, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.session_title, old.workspace_path, old.message_role, old.tags);
    END
  `);

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS search_fts_au AFTER UPDATE ON search_documents BEGIN
      INSERT INTO search_fts(search_fts, rowid, title, body, session_title, workspace_path, message_role, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.session_title, old.workspace_path, old.message_role, old.tags);
      INSERT INTO search_fts(rowid, title, body, session_title, workspace_path, message_role, tags)
      VALUES (new.rowid, new.title, new.body, new.session_title, new.workspace_path, new.message_role, new.tags);
    END
  `);

  // Only rebuild the FTS index on first creation. On subsequent startups the triggers
  // keep it in sync -- rebuilding every startup blocks the event loop for 500ms+ at scale.
  if (!ftsAlreadyExisted) {
    db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')");
  }
}

function createDocumentsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_documents (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT UNIQUE NOT NULL,
      type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      scope_key TEXT,
      staleness_key TEXT,
      content_hash TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT,
      job_id TEXT,
      run_id TEXT,
      task_id TEXT,
      agent_id TEXT,
      workspace_id TEXT,
      workspace_path TEXT,
      skill_key TEXT,
      session_key TEXT,
      session_title TEXT,
      message_index INTEGER,
      message_role TEXT,
      message_created_at TEXT,
      tags TEXT,
      created_at_ts INTEGER,
      updated_at_ts INTEGER,
      source_updated_at TEXT,
      indexed_at TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT
    )
  `);

  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_type ON search_documents(type)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_source_id ON search_documents(source_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_scope_key ON search_documents(scope_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_doc_id ON search_documents(doc_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_session_key ON search_documents(session_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_updated_at_ts ON search_documents(updated_at_ts)");
}
