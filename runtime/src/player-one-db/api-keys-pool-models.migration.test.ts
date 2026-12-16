/**
 * Additive `pool_id` and `allowed_models_json` columns (plus partial index
 * `idx_api_keys_pool_id`) arriving on a fresh 1p.db and on one upgraded from
 * the previous schema with existing `api_keys` rows.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function apiKeyColumns(db: DatabaseSync): string[] {
  return (db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>).map((column) => column.name);
}

describe("api_keys pool_id and allowed_models_json migration", () => {
  it("adds nullable pool_id, allowed_models_json and idx_api_keys_pool_id idempotently over existing rows", () => {
    const db = freshDb();
    try {
      // Seed a pre-upgrade `api_keys` table without `pool_id` or `allowed_models_json`.
      db.exec(`
        CREATE TABLE api_keys (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          key_prefix TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          revoked_at INTEGER,
          last_used_at INTEGER,
          use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
          store_preview INTEGER NOT NULL DEFAULT 1 CHECK (store_preview IN (0, 1)),
          contact_id TEXT
        )
      `);
      db.prepare(
        `INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("ak_existing", "existing key", "ek_existing1", "hash-existing", JSON.stringify(["completions"]), 1_000);

      migratePlayerOneDb(db);
      migratePlayerOneDb(db);

      const columns = apiKeyColumns(db);
      expect(columns).toContain("pool_id");
      expect(columns).toContain("allowed_models_json");
      expect(columns.filter((name) => name === "pool_id")).toHaveLength(1);
      expect(columns.filter((name) => name === "allowed_models_json")).toHaveLength(1);

      const existing = db
        .prepare("SELECT id, pool_id, allowed_models_json FROM api_keys WHERE id = ?")
        .get("ak_existing") as { id: string; pool_id: string | null; allowed_models_json: string | null } | undefined;
      expect(existing).toEqual({
        id: "ak_existing",
        pool_id: null,
        allowed_models_json: null,
      });

      const index = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_api_keys_pool_id'")
        .get() as { name: string; sql: string } | undefined;
      expect(index?.name).toBe("idx_api_keys_pool_id");
      expect(index?.sql).toMatch(/WHERE pool_id IS NOT NULL/i);

      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
    } finally {
      db.close();
    }
  });

  it("enforces json_valid on allowed_models_json while allowing NULL", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      const insert = db.prepare(
        `INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at, pool_id, allowed_models_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run("ak_null", "null models", "ek_null12345", "hash-null", JSON.stringify(["completions"]), 1, "1p", null);
      insert.run(
        "ak_valid",
        "valid models",
        "ek_valid1234",
        "hash-valid",
        JSON.stringify(["completions"]),
        1,
        "1p",
        JSON.stringify(["anthropic/claude-haiku-4-5"]),
      );
      expect(() =>
        insert.run(
          "ak_invalid",
          "invalid json",
          "ek_bad123456",
          "hash-invalid",
          JSON.stringify(["completions"]),
          1,
          "1p",
          "{not-json",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
