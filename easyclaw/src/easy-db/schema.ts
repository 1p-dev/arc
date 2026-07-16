import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../projects/types.js";

const EASY_DB_SCHEMA_VERSION = 10;

function ensureProjectAvatarColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "avatar_kind")) {
    db.exec("ALTER TABLE projects ADD COLUMN avatar_kind TEXT NOT NULL DEFAULT 'default'");
  }
  if (!columns.some((column) => column.name === "avatar_value")) {
    db.exec("ALTER TABLE projects ADD COLUMN avatar_value TEXT");
  }
  if (columns.some((column) => column.name === "icon")) {
    db.exec(`
      UPDATE projects
         SET avatar_kind = 'icon', avatar_value = 'lucide:' || icon
       WHERE icon IS NOT NULL AND trim(icon) <> '' AND avatar_kind = 'default'
    `);
  }
}

function ensureProjectPinnedColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "is_pinned")) {
    db.exec(
      "ALTER TABLE projects ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1))",
    );
  }
}

function ensureChatHistoryColumns(db: DatabaseSync): void {
  const headerColumns = db.prepare("PRAGMA table_info(chat_history_index)").all() as Array<{
    name: string;
  }>;
  const offsetColumns = db.prepare("PRAGMA table_info(chat_history_offsets)").all() as Array<{
    name: string;
  }>;
  const ensureColumn = (
    table: "chat_history_index" | "chat_history_offsets",
    columns: Array<{ name: string }>,
    name: string,
    definition: string,
  ) => {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  };

  ensureColumn("chat_history_index", headerColumns, "easySessionVersion", "INTEGER");
  ensureColumn("chat_history_index", headerColumns, "usageEpoch", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageInput", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageOutput", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn("chat_history_index", headerColumns, "usageCacheRead", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(
    "chat_history_index",
    headerColumns,
    "usageCacheWrite",
    "INTEGER NOT NULL DEFAULT 0",
  );

  ensureColumn("chat_history_offsets", offsetColumns, "usageEpoch", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageInput", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageOutput", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageCacheRead", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "usageCacheWrite", "INTEGER");
  ensureColumn("chat_history_offsets", offsetColumns, "toolCallId", "TEXT");
  ensureColumn("chat_history_offsets", offsetColumns, "toolName", "TEXT");
  ensureColumn("chat_history_offsets", offsetColumns, "toolResultIsError", "INTEGER");
}

function repairSingleProjectLinks(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT project_id, entity_type, entity_id, created_at
       FROM project_links
      WHERE entity_type IN ('job', 'scheduled_task')
      ORDER BY entity_type,
               entity_id,
               CASE WHEN project_id = ? THEN 1 ELSE 0 END,
               created_at DESC,
               project_id`,
    )
    .all(DEFAULT_PROJECT_ID) as Array<{
    project_id: string;
    entity_type: string;
    entity_id: string;
    created_at: string;
  }>;
  const seen = new Set<string>();
  const remove = db.prepare(
    `DELETE FROM project_links
      WHERE project_id = ? AND entity_type = ? AND entity_id = ?`,
  );
  for (const row of rows) {
    const key = `${row.entity_type}\u0000${row.entity_id}`;
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    remove.run(row.project_id, row.entity_type, row.entity_id);
  }
}

export function migrateEasyDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS easy_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT,
      avatar_kind TEXT NOT NULL DEFAULT 'default',
      avatar_value TEXT,
      is_pinned   INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS project_links (
      project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL,
      entity_id   TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, entity_type, entity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_project_links_entity
      ON project_links(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_project_links_project
      ON project_links(project_id, entity_type);

    CREATE TABLE IF NOT EXISTS session_projects (
      session_key TEXT PRIMARY KEY,
      project_id  TEXT NOT NULL REFERENCES projects(id),
      updated_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_session_projects_project ON session_projects(project_id);

    CREATE TABLE IF NOT EXISTS fold_sources (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_fold_sources (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_id  TEXT NOT NULL REFERENCES fold_sources(id) ON DELETE CASCADE,
      priority   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    );

    CREATE INDEX IF NOT EXISTS idx_project_fold_sources_project_priority
      ON project_fold_sources(project_id, priority DESC, source_id);
    CREATE INDEX IF NOT EXISTS idx_project_fold_sources_source
      ON project_fold_sources(source_id, project_id);

    -- Disposable gateway-owned byte-offset cache for bounded chat-history paging.
    -- Transcript JSONL files remain authoritative; these rows can always rebuild.
    CREATE TABLE IF NOT EXISTS chat_history_index (
      sessionId      TEXT PRIMARY KEY,
      transcriptPath TEXT NOT NULL,
      schemaVersion  INTEGER NOT NULL,
      lineage        TEXT,
      fileSize       INTEGER NOT NULL,
      mtimeMs        REAL NOT NULL,
      mtimeNs        TEXT,
      ctimeNs        TEXT,
      birthtimeNs    TEXT,
      fileDev        TEXT,
      fileIno        TEXT,
      prefixDigest   TEXT,
      tailChecksum   TEXT,
      itemCount      INTEGER NOT NULL DEFAULT 0,
      easySessionVersion INTEGER,
      usageEpoch     INTEGER NOT NULL DEFAULT 0,
      usageInput     INTEGER NOT NULL DEFAULT 0,
      usageOutput    INTEGER NOT NULL DEFAULT 0,
      usageCacheRead INTEGER NOT NULL DEFAULT 0,
      usageCacheWrite INTEGER NOT NULL DEFAULT 0,
      updatedAt      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_history_offsets (
      sessionId   TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      byteStart   INTEGER NOT NULL,
      byteLen     INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      role        TEXT,
      timestampMs INTEGER,
      toolCallId  TEXT,
      toolName    TEXT,
      toolResultIsError INTEGER,
      usageEpoch  INTEGER,
      usageInput  INTEGER,
      usageOutput INTEGER,
      usageCacheRead INTEGER,
      usageCacheWrite INTEGER,
      PRIMARY KEY (sessionId, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_history_index_path
      ON chat_history_index(transcriptPath);
  `);

  ensureProjectAvatarColumns(db);
  ensureProjectPinnedColumn(db);
  ensureChatHistoryColumns(db);

  db.exec("BEGIN IMMEDIATE");
  try {
    repairSingleProjectLinks(db);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_project_links_single_project
        ON project_links(entity_type, entity_id)
        WHERE entity_type IN ('job', 'scheduled_task');
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO projects (id, name, description, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?)`,
  ).run(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, now, now);
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ? AND name <> ?").run(
    DEFAULT_PROJECT_NAME,
    now,
    DEFAULT_PROJECT_ID,
    DEFAULT_PROJECT_NAME,
  );
  db.prepare(
    `INSERT INTO easy_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(EASY_DB_SCHEMA_VERSION));
}
