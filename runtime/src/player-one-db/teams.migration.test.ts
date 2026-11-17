/**
 * The teams and team_members tables arriving on a fresh database and on one
 * that was already running: schema version 61, chained after agent profiles
 * (60).
 *
 * The upgrade starts from the previous version WITH ROWS IN IT, built by
 * running the real migration and taking away only what this version adds, so
 * the test measures the upgrade a running instance takes, not a fresh boot.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

const PROJECT = "aaaaaaaa-0000-4000-8000-000000000001";
const TEAM = "bbbbbbbb-0000-4000-8000-000000000001";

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

type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };

function columns(db: DatabaseSync, table: string): Column[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Column[]).map(
    ({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }),
  );
}

function insertTeam(db: DatabaseSync, id: string, name: string): void {
  db.prepare("INSERT INTO teams (id, name, created_at, updated_at) VALUES (?, ?, 'x', 'x')").run(id, name);
}

function insertMember(db: DatabaseSync, agentId: string, reportsTo: string | null = null): void {
  db.prepare(
    "INSERT INTO team_members (team_id, agent_id, reports_to, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x')",
  ).run(TEAM, agentId, reportsTo);
}

function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  db.exec("DROP TABLE team_members");
  db.exec("DROP TABLE teams");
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

describe("the teams tables", () => {
  it("are on a fresh database with the contract's columns, defaults, keys and the members' agent index", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(columns(db, "teams")).toEqual([
        { name: "id", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
        { name: "name", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
        { name: "summary", type: "TEXT", notnull: 1, dflt_value: "''", pk: 0 },
        { name: "description", type: "TEXT", notnull: 1, dflt_value: "''", pk: 0 },
        { name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
        { name: "updated_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(columns(db, "team_members")).toEqual([
        { name: "team_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 1 },
        { name: "agent_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 2 },
        { name: "role", type: "TEXT", notnull: 1, dflt_value: "'worker'", pk: 0 },
        { name: "title", type: "TEXT", notnull: 1, dflt_value: "''", pk: 0 },
        { name: "summary", type: "TEXT", notnull: 1, dflt_value: "''", pk: 0 },
        { name: "description", type: "TEXT", notnull: 1, dflt_value: "''", pk: 0 },
        { name: "reports_to", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
        { name: "position", type: "INTEGER", notnull: 1, dflt_value: "0", pk: 0 },
        { name: "created_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
        { name: "updated_at", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
      ]);
      const indexes = db.prepare("PRAGMA index_list(team_members)").all() as Array<{ name: string }>;
      const indexed = indexes.map((index) =>
        (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>)
          .map((column) => column.name)
          .join(","),
      );
      expect(indexed.toSorted((a, b) => a.localeCompare(b))).toEqual(["agent_id", "team_id,agent_id"]);
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
    } finally {
      db.close();
    }
  });

  it("arrive on a database that was already running without touching a row, and a second boot changes nothing", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      expect(tableNames(db)).not.toContain("teams");
      expect(tableNames(db)).not.toContain("team_members");
      const before = {
        projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
        links: db.prepare("SELECT * FROM project_links ORDER BY project_id, entity_id").all(),
      };
      const after = () => ({
        projects: db.prepare("SELECT * FROM projects ORDER BY id").all(),
        links: db.prepare("SELECT * FROM project_links ORDER BY project_id, entity_id").all(),
      });

      migratePlayerOneDb(db);

      expect(tableNames(db)).toEqual(expect.arrayContaining(["teams", "team_members"]));
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      expect(after()).toEqual(before);

      insertTeam(db, TEAM, "Legal");
      insertMember(db, "scout");
      migratePlayerOneDb(db);
      expect(after()).toEqual(before);
      expect(db.prepare("SELECT team_id, agent_id, role, position FROM team_members").all()).toEqual([
        { team_id: TEAM, agent_id: "scout", role: "worker", position: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it("refuse a nameless team, a second row for one agent in one team, and a retired line naming the member itself", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(() => insertTeam(db, "nameless", "")).toThrow(/CHECK/);
      insertTeam(db, TEAM, "Legal");
      insertMember(db, "scout");
      expect(() => insertMember(db, "scout")).toThrow(/UNIQUE|PRIMARY KEY/);
      expect(() => insertMember(db, "nova", "nova")).toThrow(/CHECK/);
      insertMember(db, "nova", "scout");
      expect(db.prepare("SELECT COUNT(*) AS count FROM team_members").get()).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });

  it("take a team's members with it when the team row goes, and refuse a member of a team that does not exist", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertTeam(db, TEAM, "Legal");
      insertMember(db, "scout");
      db.prepare("DELETE FROM teams WHERE id = ?").run(TEAM);
      expect(db.prepare("SELECT COUNT(*) AS count FROM team_members").get()).toEqual({ count: 0 });
      expect(() => insertMember(db, "scout")).toThrow(/FOREIGN KEY/);
    } finally {
      db.close();
    }
  });

  it("take the version that retires reporting lines without touching a row: the teams boot step clears them", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertTeam(db, TEAM, "Legal");
      insertMember(db, "lead");
      insertMember(db, "scout", "lead");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION - 1),
      );
      const all = () => db.prepare("SELECT * FROM team_members ORDER BY agent_id").all();
      const before = all();

      migratePlayerOneDb(db);

      // The copy before this migration is what keeps the old lines, so the migration itself leaves them be.
      expect(all()).toEqual(before);
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
    } finally {
      db.close();
    }
  });
});

describe("the teams-without-reporting-lines schema version", () => {
  it("is a named constant chained after memory copies, never a literal, and is the head of the chain", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION = MEMORY_COPIES_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/export const PLAYER_ONE_DB_SCHEMA_VERSION = TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION;/);
  });
});
