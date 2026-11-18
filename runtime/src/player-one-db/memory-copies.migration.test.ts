/**
 * The memory_copies table arriving on a fresh database and on one that was
 * already running: chained after memory accounts, a new table only. Its
 * skipped and report_to columns came after, chained after teams without
 * reporting lines, and are the head of the chain: a table the earlier build
 * made gains them, keeping its rows.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

describe("the memory_copies schema version", () => {
  it("is a named constant chained after memory accounts, never a literal, and the next version chains after its columns' step", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MEMORY_COPIES_SCHEMA_VERSION = MEMORY_ACCOUNTS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const MEMORY_COPIES_REPORT_SCHEMA_VERSION = TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION \+ 1;/);
    // The next version chains after this one: paired computers in the machines list (`machines.migration.test.ts`).
    expect(source).toMatch(/MACHINES_PAIRED_COMPUTERS_SCHEMA_VERSION = MEMORY_COPIES_REPORT_SCHEMA_VERSION \+ 1;/);
  });
});

describe("the memory_copies table", () => {
  it("arrives on a database at the previous version and keeps one row per space", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE memory_copies");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      migratePlayerOneDb(db);
      const insert = db.prepare(
        "INSERT INTO memory_copies (space, id, account, state, started_at, updated_at) VALUES (?, ?, 'fold-cloud:1', 'running', 1, 1)",
      );
      insert.run("launches", "copy-1");
      expect(() => insert.run("launches", "copy-2")).toThrow(/UNIQUE|PRIMARY KEY/);
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
    } finally {
      db.close();
    }
  });
});

describe("the memory_copies skipped and report_to columns", () => {
  it("are added to a table the earlier build made, which keeps its rows", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE memory_copies");
      // The table as the earlier build made it.
      db.exec(`
        CREATE TABLE memory_copies (
          space TEXT PRIMARY KEY CHECK (length(space) > 0), id TEXT NOT NULL, account TEXT NOT NULL, target TEXT,
          state TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0,
          total INTEGER NOT NULL DEFAULT 0, refused_json TEXT NOT NULL DEFAULT '[]', left_json TEXT NOT NULL DEFAULT '[]',
          source_id TEXT, error TEXT, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        )
      `);
      db.exec(
        "INSERT INTO memory_copies (space, id, account, state, sent, started_at, updated_at) VALUES ('launches', 'copy-1', 'fold-cloud:1', 'running', 3, 1, 1)",
      );
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT sent, skipped, report_to FROM memory_copies WHERE space = 'launches'").get()).toEqual({
        sent: 3,
        skipped: 0,
        report_to: null,
      });
      // Running it again changes nothing.
      migratePlayerOneDb(db);
      const columns = (db.prepare("PRAGMA table_info(memory_copies)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      expect(columns.filter((name) => name === "skipped" || name === "report_to")).toEqual(["skipped", "report_to"]);
    } finally {
      db.close();
    }
  });
});
