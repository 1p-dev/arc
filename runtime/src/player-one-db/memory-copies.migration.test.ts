/**
 * The memory_copies table arriving on a fresh database and on one that was
 * already running: chained after memory accounts, a new table only, the head
 * of the chain.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

describe("the memory_copies schema version", () => {
  it("is a named constant chained after memory accounts, never a literal, and is the head of the chain", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MEMORY_COPIES_SCHEMA_VERSION = MEMORY_ACCOUNTS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/export const PLAYER_ONE_DB_SCHEMA_VERSION = MEMORY_COPIES_SCHEMA_VERSION;/);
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
