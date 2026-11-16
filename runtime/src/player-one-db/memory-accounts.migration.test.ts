/**
 * The memory_accounts table arriving on a fresh database and on one that was
 * already running: chained after seat keys, a new table and one index only.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function insertAccount(db: DatabaseSync, over: Record<string, unknown> = {}): void {
  const row = {
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: "https://query.fold.example",
    place: "when-picked",
    created_at: 1,
    updated_at: 1,
    ...over,
  };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO memory_accounts (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...(Object.values(row) as Array<string | number | null>),
  );
}

describe("the schema version", () => {
  it("is a named constant chained after seat keys, never a literal, and is the head of the chain", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MEMORY_ACCOUNTS_SCHEMA_VERSION = SEAT_KEYS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/export const PLAYER_ONE_DB_SCHEMA_VERSION = MEMORY_ACCOUNTS_SCHEMA_VERSION;/);
  });
});

describe("the memory_accounts table", () => {
  it("arrives on a database at the previous version and keeps what was there", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE memory_accounts");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      db.prepare(
        "INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at) VALUES ('ak_old', 'old', 'ek_x', 'h', '[]', 1)",
      ).run();
      migratePlayerOneDb(db);
      insertAccount(db);
      expect(db.prepare("SELECT id FROM api_keys").all()).toEqual([{ id: "ak_old" }]);
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT COUNT(*) AS n FROM memory_accounts").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("holds one account for each address of a provider", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertAccount(db);
      expect(() => insertAccount(db, { id: "fold-cloud:2" })).toThrow(/UNIQUE/);
      insertAccount(db, { id: "fold-community:1", provider: "fold-community" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM memory_accounts").get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});
