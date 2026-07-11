import type { DatabaseSync } from "node:sqlite";

import { DEFAULT_PROJECT_ID } from "../projects/types.js";

const EASY_DB_SCHEMA_VERSION = 1;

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
  `);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO projects (id, name, description, created_at, updated_at)
     VALUES (?, 'Default', NULL, ?, ?)`,
  ).run(DEFAULT_PROJECT_ID, now, now);
  db.prepare(
    `INSERT INTO easy_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(EASY_DB_SCHEMA_VERSION));
}
