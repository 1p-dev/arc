/**
 * The seat_keys table arriving on a fresh database and on one that was
 * already running: schema version 64, chained after machines (63), a new
 * table and two indexes only.
 * The upgrade starts from the previous version with rows in it, built by
 * running the real migration and taking away only what this version adds.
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

function insertSeatKey(db: DatabaseSync, over: Record<string, unknown> = {}): void {
  const row = {
    key_id: "ak_1",
    claim_id: "claim-1",
    resource: "machine:box",
    session_key: "agent:main:lead",
    agent_id: "main",
    project_id: "project-a",
    vault_item_id: "item-1",
    created_at: 1,
    expires_at: 2,
    ...over,
  };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO seat_keys (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...(Object.values(row) as Array<string | number | null>),
  );
}

describe("the schema version", () => {
  it("is a named constant chained after machines, never a literal, so the next table chains after it", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const SEAT_KEYS_SCHEMA_VERSION = MACHINES_SCHEMA_VERSION \+ 1;/);
    // The next table chains after this one: memory accounts (`memory-accounts.migration.test.ts`).
    expect(source).toMatch(/const MEMORY_ACCOUNTS_SCHEMA_VERSION = SEAT_KEYS_SCHEMA_VERSION \+ 1;/);
    expect(PLAYER_ONE_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(64);
  });
});

describe("the seat_keys table", () => {
  it("is on a fresh database with its columns and indexes, at the current schema", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
      const columns = (db.prepare("PRAGMA table_info(seat_keys)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).toEqual([
        "key_id",
        "claim_id",
        "resource",
        "session_key",
        "agent_id",
        "arc_team",
        "task",
        "project_id",
        "vault_item_id",
        "created_at",
        "expires_at",
        "ended_at",
        "end_reason",
        "vault_removed_at",
        "harness",
      ]);
      const indexes = (db.prepare("PRAGMA index_list(seat_keys)").all() as Array<{ name: string }>).map((i) => i.name);
      expect(indexes).toEqual(expect.arrayContaining(["idx_seat_keys_live_claim", "idx_seat_keys_session"]));
    } finally {
      db.close();
    }
  });

  it("arrives on a database at the previous version and keeps what was there", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE seat_keys");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      db.prepare(
        "INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at) VALUES ('ak_old', 'old', 'ek_x', 'h', '[\"completions\"]', 1)",
      ).run();
      migratePlayerOneDb(db);
      insertSeatKey(db);
      expect(db.prepare("SELECT id FROM api_keys").all()).toEqual([{ id: "ak_old" }]);
      expect(db.prepare("SELECT key_id FROM seat_keys").all()).toEqual([{ key_id: "ak_1" }]);
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT COUNT(*) AS n FROM seat_keys").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("takes the harness a key is for as a nullable column on a table made before it, and keeps its rows", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("ALTER TABLE seat_keys DROP COLUMN harness");
      insertSeatKey(db);
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT key_id, harness FROM seat_keys").all()).toEqual([{ key_id: "ak_1", harness: null }]);
      insertSeatKey(db, { key_id: "ak_2", claim_id: "claim-2", harness: "kimi" });
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT key_id, harness FROM seat_keys ORDER BY key_id").all()).toEqual([
        { key_id: "ak_1", harness: null },
        { key_id: "ak_2", harness: "kimi" },
      ]);
    } finally {
      db.close();
    }
  });

  it("holds one live key for a claim, any number of ended ones, and an end only with its reason", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertSeatKey(db);
      expect(() => insertSeatKey(db, { key_id: "ak_2" })).toThrow(/UNIQUE/);
      db.prepare("UPDATE seat_keys SET ended_at = 5, end_reason = 'released' WHERE key_id = 'ak_1'").run();
      insertSeatKey(db, { key_id: "ak_2" });
      expect(() => db.prepare("UPDATE seat_keys SET ended_at = 6 WHERE key_id = 'ak_2'").run()).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });
});
