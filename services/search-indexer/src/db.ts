import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { ensureVectorSchema } from "./vectors.js";

const require = createRequire(import.meta.url);

export type Statement = {
  run: (...args: unknown[]) => { changes: number };
  get: (...args: unknown[]) => Record<string, unknown> | undefined;
  all: (...args: unknown[]) => Array<Record<string, unknown>>;
  iterate: (...args: unknown[]) => IterableIterator<Record<string, unknown>>;
};

export type Database = {
  prepare: (sql: string) => Statement;
  exec: (sql: string) => void;
  close: () => void;
  pragma: (source: string, options?: { simple?: boolean }) => unknown;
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
  // Tuning kept minimal because steady memory is the priority. mmap is DISABLED: mapped DB
  // pages count toward the container's RSS, and the OS page cache already serves repeated
  // reads via normal syscalls, so mmap mostly just inflated resident memory (~+64MB) for a
  // marginal cold-read gain. A small page cache + in-memory temp store keep hot pages and
  // sorts off disk without holding much resident.
  db.pragma("mmap_size = 0");        // no memory-mapped I/O (OS page cache serves reads)
  db.pragma("cache_size = -16384");  // ~16 MB page cache (negative = KiB)
  db.pragma("temp_store = MEMORY");
  return db;
}

/**
 * Index schema/document-shape version. Bump this whenever the *shape* of indexed
 * documents changes (fields, titles, what gets indexed/skipped, tokenizer, ranking
 * columns) so the service self-heals: on startup a stored version older than this
 * triggers one streaming full reindex (see index.ts), then the version is bumped.
 *
 * History:
 *   1 - original FTS5 document shape
 *   2 - drop tool-result messages; session-title titles on message hits
 *   3 - strip injected "(untrusted metadata)" JSON blocks from message text
 *   4 - gateway-reader identity: session_key + lineage + seq, with locator enrichment
 *   5 - who wrote each message (message_speaker) and the sticky public_chat flag
 *       on every row of a public sandboxed agent's chat (review of audit item A3)
 *   6 - no row the gateway marks unsearchable: a system entry no memory keeps,
 *       such as the per-turn context block or the save-your-learning reminder
 *   7 - a session read deletes the rows of its window it no longer builds. v6
 *       only stopped building the unsearchable rows, and its rebuild left the
 *       ones already stored (same lineage, inside the seq range): on mai
 *       23,093 of 23,182 stayed. A tenant that recorded 6 rebuilds once more.
 *   8 - no progress-note line ("[*] ...") in an agent reply's indexed text
 */
export const CURRENT_INDEX_VERSION = 8;

/** Read the stored index schema version (0 on a fresh DB). */
export function readIndexVersion(db: Database): number {
  const v = db.pragma("user_version", { simple: true });
  return typeof v === "number" ? v : Number(v) || 0;
}

/** Record the index schema version after a successful full reindex. */
export function writeIndexVersion(db: Database, version: number): void {
  db.pragma(`user_version = ${Math.floor(version)}`);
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
  // When a long sweep last moved. Counters alone cannot separate a working run from a wedged
  // one, because both sit at their last written value; this timestamp is what makes the
  // difference observable.
  ensureTableColumn(db, "search_sync_runs", "progress_at", "TEXT");
  // Sessions a run deliberately did not read because an earlier failure's backoff
  // had not run out. Not errors, but a run that held sessions back is not clean,
  // and its row has to say so. An older build leaves the column NULL.
  ensureTableColumn(db, "search_sync_runs", "held_back_count", "INTEGER");

  db.exec(`
    CREATE TABLE IF NOT EXISTS search_sync_cursors (
      source TEXT PRIMARY KEY,
      cursor_value TEXT,
      seen_run_id TEXT,
      updated_at TEXT NOT NULL
    )
  `);
  ensureTableColumn(db, "search_sync_cursors", "seen_run_id", "TEXT");

  // Items a sweep could not index, one row per scope, so the next run holds them
  // back instead of failing on them again. A new table rather than new columns:
  // an older build never reads it, so rolling back is safe, and it leaves the
  // session cursor format (and with it every stored cursor) untouched. One row,
  // `catalog:sessions`, records a session catalogue the indexer cannot walk.
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_index_failures (
      scope_key TEXT PRIMARY KEY,
      error_code TEXT NOT NULL,
      item_rev TEXT,
      attempts INTEGER NOT NULL DEFAULT 1,
      first_failed_at TEXT NOT NULL,
      last_failed_at TEXT NOT NULL,
      next_retry_at TEXT NOT NULL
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
  ensureTableColumn(db, "search_documents", "lineage", "TEXT");
  ensureTableColumn(db, "search_documents", "seq", "INTEGER");
  ensureTableColumn(db, "search_documents", "entry_id", "TEXT");
  ensureTableColumn(db, "search_documents", "entry_ts", "INTEGER");
  ensureTableColumn(db, "search_documents", "turn_no", "INTEGER");
  ensureTableColumn(db, "search_documents", "chunk_no", "INTEGER");
  ensureTableColumn(db, "search_documents", "chunk_count", "INTEGER");
  ensureTableColumn(db, "search_documents", "message_speaker", "TEXT");
  ensureTableColumn(db, "search_documents", "public_chat", "INTEGER");
  dropTableColumnIfPresent(db, "search_documents", "message_index");
  createDocumentIndexes(db);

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

  // Weighted bm25 ranking. Column order matches the FTS table: title, body, session_title,
  // workspace_path, message_role, tags. Boost the title and session_title (the chat name)
  // well above body, and down-weight message_role/tags so type-filter tokens don't dominate
  // ranking. Setting it as the table's default rank means `ORDER BY search_fts.rank` uses
  // these weights while keeping FTS5's top-N optimisation. Idempotent; safe to re-run.
  db.exec("INSERT INTO search_fts(search_fts, rank) VALUES('rank', 'bm25(8.0, 1.0, 6.0, 2.0, 0.1, 0.1)')");

  // Only rebuild the FTS index on first creation. On subsequent startups the triggers
  // keep it in sync -- rebuilding every startup blocks the event loop for 500ms+ at scale.
  if (!ftsAlreadyExisted) {
    db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')");
  }

  // Meaning search's vectors, empty until the operator switches it on (vectors.ts).
  ensureVectorSchema(db);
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
      lineage TEXT,
      seq INTEGER,
      entry_id TEXT,
      entry_ts INTEGER,
      turn_no INTEGER,
      chunk_no INTEGER,
      chunk_count INTEGER,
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

}

function createDocumentIndexes(db: Database): void {
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_type ON search_documents(type)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_source_id ON search_documents(source_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_scope_key ON search_documents(scope_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_doc_id ON search_documents(doc_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_session_key ON search_documents(session_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_entry_id ON search_documents(session_key, entry_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_session_lineage_seq ON search_documents(session_key, lineage, seq)");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_search_documents_session_row_identity
    ON search_documents(session_key, lineage, seq, chunk_no)
    WHERE type = 'session_message'
      AND session_key IS NOT NULL
      AND lineage IS NOT NULL
      AND seq IS NOT NULL
      AND chunk_no IS NOT NULL
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_search_documents_updated_at_ts ON search_documents(updated_at_ts)");
}

function ensureTableColumn(
  db: Database,
  tableName: string,
  columnName: string,
  definition: string,
): void {
  const columns = db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
  if (columns.some((column) => column.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

function dropTableColumnIfPresent(
  db: Database,
  tableName: string,
  columnName: string,
): void {
  const columns = db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
  if (!columns.some((column) => column.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} DROP COLUMN ${columnName}`);
}
