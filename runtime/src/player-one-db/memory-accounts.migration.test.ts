/**
 * The memory_accounts table arriving on a fresh database and on one that was
 * already running: chained after seat keys, with its address uniqueness index
 * and the vault-item index added in MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findStoredMemoryAccountsByVaultItemId } from "../memory-providers/accounts/store.js";
import { captureEnv } from "../test-utils/env.js";
import { closePlayerOneDb, getPlayerOneDb, PLAYER_ONE_DB_FILENAME, setPlayerOneDbPathForTests } from "./database.js";
import { listPreMigrationCopies, PRE_MIGRATION_COPY_DIRNAME } from "./pre-migration-copy.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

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
  it("is a named constant chained after seat keys, never a literal", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MEMORY_ACCOUNTS_SCHEMA_VERSION = SEAT_KEYS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION = AGENT_MCP_SERVERS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/export const PLAYER_ONE_DB_SCHEMA_VERSION = MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION;/);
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

  it("upgrades from the previous 1p.db version with a pre-migration copy and creates idx_memory_accounts_vault_item", () => {
    const env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-accounts-upgrade-"));
    const dbFile = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      // Seed a database at the previous schema version without idx_memory_accounts_vault_item.
      setPlayerOneDbPathForTests(dbFile);
      const seeded = getPlayerOneDb();
      insertAccount(seeded, {
        id: "fold-cloud:linked",
        url: "https://linked.fold.example",
        credential_ref: JSON.stringify({ source: "vault", provider: "player-one", id: "v-mem-1" }),
      });
      insertAccount(seeded, {
        id: "fold-cloud:bad-json",
        url: "https://bad.fold.example",
        credential_ref: "{corrupt",
      });
      seeded.exec("DROP INDEX idx_memory_accounts_vault_item");
      seeded
        .prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'")
        .run(String(PLAYER_ONE_DB_SCHEMA_VERSION - 1));
      closePlayerOneDb();

      const upgraded = getPlayerOneDb();
      expect(readStoredPlayerOneDbSchemaVersion(upgraded)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      const index = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_accounts_vault_item'")
        .get() as { name: string } | undefined;
      expect(index?.name).toBe("idx_memory_accounts_vault_item");
      expect(findStoredMemoryAccountsByVaultItemId("v-mem-1").map((a) => a.id)).toEqual(["fold-cloud:linked"]);

      const copies = listPreMigrationCopies(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME), PLAYER_ONE_DB_FILENAME);
      expect(copies).toHaveLength(1);
      expect(path.basename(copies[0])).toMatch(new RegExp(`^1p\\.db\\.pre-v${PLAYER_ONE_DB_SCHEMA_VERSION}-`));
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      env.restore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("opens a database recorded ahead of this build without taking a pre-migration copy and keeps rows readable", () => {
    const env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-accounts-ahead-"));
    const dbFile = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      setPlayerOneDbPathForTests(dbFile);
      const seeded = getPlayerOneDb();
      insertAccount(seeded, {
        id: "fold-cloud:ahead",
        url: "https://ahead.fold.example",
        credential_ref: JSON.stringify({
          source: "vault",
          provider: "player-one",
          id: "v-mem-ahead",
        }),
      });
      seeded
        .prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'")
        .run(String(PLAYER_ONE_DB_SCHEMA_VERSION + 1));
      closePlayerOneDb();

      expect(findStoredMemoryAccountsByVaultItemId("v-mem-ahead").map((a) => a.id)).toEqual(["fold-cloud:ahead"]);
      expect(listPreMigrationCopies(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME), PLAYER_ONE_DB_FILENAME)).toEqual(
        [],
      );
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      env.restore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
