/**
 * `project_knowledge_settings.search_mode` takes `auto` (Frank, 2026-11-20: a
 * repository space is searched only when named unless a project switches it
 * to automatic, which must be stored outright). SQLite cannot change a CHECK,
 * so a table made when the column allowed only `named` is rebuilt once,
 * keeping every row, and a fresh or already rebuilt table is left alone.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ensureProjectParentsSchema } from "./project-parents-schema.js";

type SettingRow = {
  project_id: string;
  item_type: string;
  item_id: string;
  pass_on: number;
  inherited_access: string | null;
  updated_at: string;
  search_mode: string | null;
};

/** A database as the build before `auto` left it: the table, then the column added with its old CHECK. */
function olderDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY)");
  db.exec("INSERT INTO projects (id) VALUES ('p1'), ('p2')");
  db.exec(`
    CREATE TABLE project_knowledge_settings (
      project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      item_type        TEXT NOT NULL CHECK (item_type IN ('memory', 'workspace', 'source')),
      item_id          TEXT NOT NULL,
      pass_on          INTEGER NOT NULL DEFAULT 1 CHECK (pass_on IN (0, 1)),
      inherited_access TEXT CHECK (inherited_access IN ('use', 'none')),
      updated_at       TEXT NOT NULL,
      PRIMARY KEY (project_id, item_type, item_id)
    )
  `);
  db.exec("ALTER TABLE project_knowledge_settings ADD COLUMN search_mode TEXT CHECK (search_mode IN ('named'))");
  db.exec(`
    INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
    VALUES ('p1', 'memory', 'repo', 1, NULL, '2026-11-19T00:00:00.000Z', 'named'),
           ('p1', 'workspace', 'files', 0, 'use', '2026-11-19T00:00:01.000Z', NULL),
           ('p2', 'source', 'fold:code', 1, 'none', '2026-11-19T00:00:02.000Z', NULL)
  `);
  return db;
}

function rows(db: DatabaseSync): SettingRow[] {
  return db
    .prepare("SELECT * FROM project_knowledge_settings ORDER BY project_id, item_type, item_id")
    .all() as SettingRow[];
}

function insertAuto(db: DatabaseSync, itemId: string): void {
  db.prepare(
    `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at, search_mode)
     VALUES ('p2', 'memory', ?, 1, NULL, '2026-11-20T00:00:00.000Z', 'auto')`,
  ).run(itemId);
}

describe("project_knowledge_settings takes search_mode auto", () => {
  it("rebuilds a table whose CHECK allowed only named, keeping every row as it was", () => {
    const db = olderDatabase();
    const before = rows(db);
    expect(() => insertAuto(db, "too-early")).toThrow(/CHECK constraint failed/);

    ensureProjectParentsSchema(db);
    expect(rows(db)).toEqual(before);
    insertAuto(db, "repo");
    expect(rows(db)).toHaveLength(4);
    expect(() =>
      db
        .prepare(
          `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, updated_at, search_mode)
           VALUES ('p2', 'memory', 'x', 1, '2026-11-20T00:00:00.000Z', 'sometimes')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });

  it("leaves out a row whose project is gone rather than failing the boot", () => {
    const db = olderDatabase();
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`
      INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at)
      VALUES ('gone', 'memory', 'repo', 0, NULL, '2026-11-19T00:00:03.000Z')
    `);
    db.exec("PRAGMA foreign_keys = ON");
    const kept = rows(db).filter((row) => row.project_id !== "gone");

    expect(() => ensureProjectParentsSchema(db)).not.toThrow();
    expect(rows(db)).toEqual(kept);
  });

  it("keeps the table's tie to its project after the rebuild", () => {
    const db = olderDatabase();
    ensureProjectParentsSchema(db);
    db.exec("DELETE FROM projects WHERE id = 'p1'");
    expect(rows(db).map((row) => row.project_id)).toEqual(["p2"]);
  });

  it("is safe to repeat: a rebuilt table, and a fresh one, are left as they are", () => {
    const db = olderDatabase();
    ensureProjectParentsSchema(db);
    insertAuto(db, "repo");
    const sql = () =>
      (
        db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project_knowledge_settings'")
          .get() as {
          sql: string;
        }
      ).sql;
    const once = { sql: sql(), rows: rows(db) };
    ensureProjectParentsSchema(db);
    expect({ sql: sql(), rows: rows(db) }).toEqual(once);

    const fresh = new DatabaseSync(":memory:");
    fresh.exec("CREATE TABLE projects (id TEXT PRIMARY KEY)");
    fresh.exec("INSERT INTO projects (id) VALUES ('p2')");
    ensureProjectParentsSchema(fresh);
    insertAuto(fresh, "repo");
    ensureProjectParentsSchema(fresh);
    expect(rows(fresh).map((row) => row.search_mode)).toEqual(["auto"]);
  });
});
