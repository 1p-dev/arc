/**
 * Project parents arriving on a database that already holds projects: schema
 * version 59, chained after the share kinds' fold (58).
 *
 * The starting point is the previous version WITH ROWS IN IT, built by running
 * the real migration and taking away only what this version adds, so the test
 * measures the upgrade a running instance takes, not a fresh boot.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

const G1 = "aaaaaaaa-0000-4000-8000-000000000001";
const EUROPE = "aaaaaaaa-0000-4000-8000-000000000002";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  db.exec("DROP TABLE project_knowledge_settings");
  db.exec("DROP INDEX idx_projects_parent");
  db.exec("ALTER TABLE projects DROP COLUMN parent_id");
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
  );
  const insert = db.prepare(
    "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, NULL, '2026-10-01', '2026-10-01')",
  );
  insert.run(G1, "Northwind Holding");
  insert.run(EUROPE, "Europe");
}

describe("adding project parents to a database that was already running", () => {
  it("an existing database gains parent_id and project_knowledge_settings without touching rows", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      expect(columnNames(db, "projects")).not.toContain("parent_id");
      const before = db.prepare("SELECT * FROM projects ORDER BY id").all();

      migratePlayerOneDb(db);

      expect(columnNames(db, "projects")).toContain("parent_id");
      expect(tableNames(db)).toContain("project_knowledge_settings");
      const after = db.prepare("SELECT * FROM projects ORDER BY id").all() as Array<Record<string, unknown>>;
      expect(after.map(({ parent_id: parentId, ...row }) => ({ row, parentId }))).toEqual(
        before.map((row) => ({ row, parentId: null })),
      );
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
      // A second boot changes nothing.
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(after);
    } finally {
      db.close();
    }
  });

  it("the parent pointer refuses a missing project, and the restore's single DELETE of every project still succeeds", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);
      expect(() =>
        db
          .prepare("UPDATE projects SET parent_id = ? WHERE id = ?")
          .run("aaaaaaaa-0000-4000-8000-00000000dead", EUROPE),
      ).toThrow(/FOREIGN KEY/);
      db.prepare("UPDATE projects SET parent_id = ? WHERE id = ?").run(G1, EUROPE);
      // Deleting the parent alone breaks the pointer; deleting all at once does not.
      expect(() => db.prepare("DELETE FROM projects WHERE id = ?").run(G1)).toThrow(/FOREIGN KEY/);
      db.exec("DELETE FROM session_projects; DELETE FROM project_links; DELETE FROM projects;");
      expect(db.prepare("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it("the knowledge settings table keeps only use or none and goes with its project", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.prepare(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, 'Northwind Holding', NULL, 'x', 'x')",
      ).run(G1);
      const insert = db.prepare(
        `INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, inherited_access, updated_at)
         VALUES (?, ?, 'space-1', ?, ?, 'x')`,
      );
      expect(() => insert.run(G1, "memory", 1, "manage")).toThrow(/CHECK/);
      expect(() => insert.run(G1, "agent", 1, null)).toThrow(/CHECK/);
      insert.run(G1, "memory", 0, null);
      db.prepare("DELETE FROM projects WHERE id = ?").run(G1);
      expect(db.prepare("SELECT COUNT(*) AS count FROM project_knowledge_settings").get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });
});
