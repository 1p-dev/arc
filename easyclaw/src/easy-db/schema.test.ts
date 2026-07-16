import { describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../projects/types.js";
import { migrateEasyDb } from "./schema.js";

describe("easy.db schema", () => {
  it("creates the disposable gateway chat-history cache", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migrateEasyDb(db);
    migrateEasyDb(db);

    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_history_%' ORDER BY name",
      )
      .all();
    expect(tables).toEqual([{ name: "chat_history_index" }, { name: "chat_history_offsets" }]);
    expect(db.prepare("SELECT value FROM easy_meta WHERE key = 'schema_version'").get()).toEqual({
      value: "9",
    });
    db.close();
  });

  it("adds history metadata columns to an existing chat-history cache", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE chat_history_index (
        sessionId TEXT PRIMARY KEY,
        transcriptPath TEXT NOT NULL,
        schemaVersion INTEGER NOT NULL,
        lineage TEXT,
        fileSize INTEGER NOT NULL,
        mtimeMs REAL NOT NULL,
        mtimeNs TEXT,
        ctimeNs TEXT,
        birthtimeNs TEXT,
        fileDev TEXT,
        fileIno TEXT,
        prefixDigest TEXT,
        tailChecksum TEXT,
        itemCount INTEGER NOT NULL DEFAULT 0,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE chat_history_offsets (
        sessionId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        byteStart INTEGER NOT NULL,
        byteLen INTEGER NOT NULL,
        kind TEXT NOT NULL,
        role TEXT,
        timestampMs INTEGER,
        PRIMARY KEY (sessionId, seq)
      );
    `);

    migrateEasyDb(db);

    const headerColumns = db.prepare("PRAGMA table_info(chat_history_index)").all() as Array<{
      name: string;
    }>;
    const offsetColumns = db.prepare("PRAGMA table_info(chat_history_offsets)").all() as Array<{
      name: string;
    }>;
    expect(headerColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "easySessionVersion",
        "usageEpoch",
        "usageInput",
        "usageOutput",
        "usageCacheRead",
        "usageCacheWrite",
      ]),
    );
    expect(offsetColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "usageEpoch",
        "usageInput",
        "usageOutput",
        "usageCacheRead",
        "usageCacheWrite",
        "toolCallId",
        "toolName",
        "toolResultIsError",
      ]),
    );
    db.close();
  });

  it("migrates the temporary project icon column into the avatar reference", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        icon TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, icon, created_at, updated_at)
      VALUES ('legacy', 'Legacy', 'brain', '2026-01-01', '2026-01-01');
    `);

    migrateEasyDb(db);

    expect(
      db
        .prepare("SELECT avatar_kind, avatar_value, is_pinned FROM projects WHERE id = 'legacy'")
        .get(),
    ).toEqual({ avatar_kind: "icon", avatar_value: "lucide:brain", is_pinned: 0 });
    db.close();
  });

  it("repairs legacy multi-project jobs and scheduled tasks before enforcing uniqueness", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_links (
        project_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, entity_type, entity_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `);
    const insertProject = db.prepare(
      "INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    insertProject.run(DEFAULT_PROJECT_ID, "Default", "2026-01-01", "2026-01-01");
    insertProject.run("one", "One", "2026-01-01", "2026-01-01");
    insertProject.run("two", "Two", "2026-01-01", "2026-01-01");
    const insertLink = db.prepare(
      "INSERT INTO project_links (project_id, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)",
    );
    insertLink.run(DEFAULT_PROJECT_ID, "job", "job-1", "2026-03-01");
    insertLink.run("one", "job", "job-1", "2026-01-01");
    insertLink.run("one", "scheduled_task", "task-1", "2026-01-01");
    insertLink.run("two", "scheduled_task", "task-1", "2026-02-01");
    insertLink.run("one", "workspace", "workspace-1", "2026-01-01");
    insertLink.run("two", "workspace", "workspace-1", "2026-02-01");

    migrateEasyDb(db);

    const projectColumns = db.prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["avatar_kind", "avatar_value", "is_pinned"]),
    );

    expect(db.prepare("SELECT name FROM projects WHERE id = ?").get(DEFAULT_PROJECT_ID)).toEqual({
      name: DEFAULT_PROJECT_NAME,
    });

    expect(
      db
        .prepare(
          "SELECT project_id FROM project_links WHERE entity_type = 'job' AND entity_id = 'job-1'",
        )
        .all(),
    ).toEqual([{ project_id: "one" }]);
    expect(
      db
        .prepare(
          "SELECT project_id FROM project_links WHERE entity_type = 'scheduled_task' AND entity_id = 'task-1'",
        )
        .all(),
    ).toEqual([{ project_id: "two" }]);
    expect(
      db
        .prepare(
          "SELECT project_id FROM project_links WHERE entity_type = 'workspace' AND entity_id = 'workspace-1' ORDER BY project_id",
        )
        .all(),
    ).toEqual([{ project_id: "one" }, { project_id: "two" }]);
    expect(() => insertLink.run("two", "job", "job-1", "2026-04-01")).toThrow(
      /UNIQUE constraint failed/,
    );
    db.close();
  });
});
