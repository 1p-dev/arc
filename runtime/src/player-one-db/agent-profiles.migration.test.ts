/**
 * The agent_profiles table arriving on a fresh database and on one that was
 * already running. The table came in schema version 60, chained after project
 * parents (59).
 *
 * The upgrade starts from a running database WITH ROWS IN IT, built by running
 * the real migration and taking away only the table, then marked one version
 * behind the current one (`PLAYER_ONE_DB_SCHEMA_VERSION - 1`, so 60 once teams
 * took 61, not the 59 the table followed). The test measures a boot that finds
 * the table missing on a running instance, not a fresh boot.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

const PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function schemaVersion(db: DatabaseSync): unknown {
  return db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get();
}

function insertProfile(db: DatabaseSync, agentId: string, profile: string, provenance: string): void {
  db.prepare(
    `INSERT INTO agent_profiles (agent_id, profile, worker_kind, provenance, created_at, updated_at)
     VALUES (?, ?, NULL, ?, '2026-11-11', '2026-11-11')`,
  ).run(agentId, profile, provenance);
}

function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  db.exec("DROP TABLE agent_profiles");
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
  );
  db.prepare(
    "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, 'Holding', NULL, 'x', 'x')",
  ).run(PROJECT);
  db.prepare(
    "INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access) VALUES (?, 'agent', 'scout', 'x', 'use')",
  ).run(PROJECT);
}

describe("the agent_profiles table", () => {
  it("is on a fresh database with its columns, its key and its index on the profile", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      const columns = db.prepare("PRAGMA table_info(agent_profiles)").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;
      expect(columns.map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk }))).toEqual([
        { name: "agent_id", type: "TEXT", notnull: 0, pk: 1 },
        { name: "profile", type: "TEXT", notnull: 1, pk: 0 },
        { name: "worker_kind", type: "TEXT", notnull: 0, pk: 0 },
        { name: "provenance", type: "TEXT", notnull: 1, pk: 0 },
        { name: "created_at", type: "TEXT", notnull: 1, pk: 0 },
        { name: "updated_at", type: "TEXT", notnull: 1, pk: 0 },
      ]);
      const indexed = (db.prepare("PRAGMA index_list(agent_profiles)").all() as Array<{ name: string }>).map((index) =>
        (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>)
          .map((column) => column.name)
          .join(","),
      );
      expect(indexed.toSorted((a, b) => a.localeCompare(b))).toEqual(["agent_id", "profile"]);
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
    } finally {
      db.close();
    }
  });

  it("arrives on a database that was already running without touching a row, and a second boot changes nothing", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      expect(tableNames(db)).not.toContain("agent_profiles");
      const before = {
        projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
        links: db.prepare("SELECT * FROM project_links ORDER BY project_id, entity_id").all(),
      };

      migratePlayerOneDb(db);

      expect(tableNames(db)).toContain("agent_profiles");
      expect(db.prepare("SELECT COUNT(*) AS count FROM agent_profiles").get()).toEqual({ count: 0 });
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      const after = () => ({
        projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
        links: db.prepare("SELECT * FROM project_links ORDER BY project_id, entity_id").all(),
      });
      expect(after()).toEqual(before);

      insertProfile(db, "scout", "worker", "guessed");
      migratePlayerOneDb(db);
      expect(after()).toEqual(before);
      expect(db.prepare("SELECT agent_id, profile, provenance FROM agent_profiles").all()).toEqual([
        { agent_id: "scout", profile: "worker", provenance: "guessed" },
      ]);
    } finally {
      db.close();
    }
  });

  it("keeps one row an agent, refuses a provenance that is neither chosen nor guessed, and takes a profile this image does not know", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertProfile(db, "scout", "worker", "guessed");
      expect(() => insertProfile(db, "scout", "main", "chosen")).toThrow(/UNIQUE|PRIMARY KEY/);
      expect(() => insertProfile(db, "nova", "public", "inferred")).toThrow(/CHECK/);
      // A later image's profile must survive a rollback to this one.
      insertProfile(db, "builder", "a-profile-a-later-image-added", "chosen");
      expect(db.prepare("SELECT COUNT(*) AS count FROM agent_profiles").get()).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });

  it("reaches an agent's projects through project_links, with no project column of its own", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);
      insertProfile(db, "scout", "worker", "guessed");
      insertProfile(db, "elsewhere", "worker", "guessed");
      const rows = db
        .prepare(
          `SELECT p.agent_id FROM agent_profiles p
             JOIN project_links l ON l.entity_type = 'agent' AND l.entity_id = p.agent_id
            WHERE l.project_id = ?`,
        )
        .all(PROJECT);
      expect(rows).toEqual([{ agent_id: "scout" }]);
    } finally {
      db.close();
    }
  });
});
