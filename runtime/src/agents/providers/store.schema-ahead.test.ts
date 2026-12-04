import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listPreMigrationCopies, PRE_MIGRATION_COPY_DIRNAME } from "../../player-one-db/pre-migration-copy.js";
import { captureEnv } from "../../test-utils/env.js";
import {
  onStoreSchemaUnknown,
  resetStoreSchemaUnknownListenersForTest,
  type StoreSchemaUnknownEvent,
} from "../store-open-events.js";
import {
  closeProvidersStore,
  countProviders,
  findProvidersByRouterManagementKey,
  PROVIDERS_SCHEMA_VERSION,
  setProvidersDbPathForTests,
} from "./store.js";

/**
 * #560. Every migration block is `current < N`, so a store recorded at or above
 * the newest version skips all of them, `migrate()` returns normally, and the
 * store is read against a schema this build does not know. There is no failure,
 * so #558's notice cannot fire. These pin that it says so instead of nothing.
 */
describe("providers store opened at a schema this build does not know", () => {
  let root: string;
  let dbPath: string;
  let seen: StoreSchemaUnknownEvent[];
  let unsub: () => void;

  const writeSchemaVersion = (value: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS providers_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(value);
    db.close();
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-schema-ahead-"));
    dbPath = path.join(root, "providers.db");
    seen = [];
    unsub = onStoreSchemaUnknown((event) => seen.push(event));
    setProvidersDbPathForTests(dbPath);
  });

  afterEach(() => {
    unsub();
    resetStoreSchemaUnknownListenersForTest();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("says so when the recorded version is ahead of this build", () => {
    writeSchemaVersion("99");
    countProviders();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ store: "providers", recorded: "99", readable: true });
    expect(seen[0].expected).toBeLessThan(99);
  });

  it("says so, differently, when the recorded version is not a number", () => {
    // NaN < N is false, so a corrupt value skips every block in the same silence
    // as a newer one. The event has to carry which it was.
    writeSchemaVersion('"banana"');
    countProviders();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ store: "providers", readable: false });
  });

  it("stays silent on a store this build does know", () => {
    // The negative that keeps the notice worth reading: an ordinary store, and
    // a freshly created one, must produce nothing at all.
    countProviders();
    expect(seen).toEqual([]);
  });

  it("still opens and serves the store rather than refusing it", () => {
    // Nothing falls back here, which is exactly why the failed-open wording
    // would be wrong: the store is in use.
    writeSchemaVersion("99");
    expect(() => countProviders()).not.toThrow();
    expect(typeof countProviders()).toBe("number");
  });

  it("upgrades a version 2 store to version 3 with a pre-migration copy and creates the router key index", () => {
    const env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    process.env.PLAYER_ONE_STATE_DIR = root;
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT,
          enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT, position INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER, updated_by TEXT
        );
        CREATE INDEX idx_providers_position ON providers(position);
        CREATE TABLE providers_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      `);
      db.prepare(
        `INSERT INTO providers (id, type, base_url, enabled, discovery, meta_json, position)
         VALUES ('cliproxy-prod', 'cliproxy', 'https://router.example.test', 1, 1, ?, 0)`,
      ).run(JSON.stringify({ routerPanel: { managementKeyVaultItemId: "v-router-1" } }));
      db.prepare(
        `INSERT INTO providers (id, type, enabled, discovery, meta_json, position)
         VALUES ('bad-json', 'openai', 1, 0, '{not-json', 1)`,
      ).run();
      db.prepare(`INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', '2')`).run();
      db.close();

      expect(findProvidersByRouterManagementKey("v-router-1").map((p) => p.id)).toEqual(["cliproxy-prod"]);
      expect(seen).toEqual([]);

      const copies = listPreMigrationCopies(path.join(root, PRE_MIGRATION_COPY_DIRNAME), "providers.db");
      expect(copies).toHaveLength(1);
      expect(path.basename(copies[0])).toMatch(new RegExp(`^providers\\.db\\.pre-v${PROVIDERS_SCHEMA_VERSION}-`));

      closeProvidersStore();
      const migrated = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const version = migrated
          .prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`)
          .get() as { value_json: string };
        expect(JSON.parse(version.value_json)).toBe(PROVIDERS_SCHEMA_VERSION);
        const index = migrated
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_providers_router_mgmt_key'`)
          .get() as { name: string } | undefined;
        expect(index?.name).toBe("idx_providers_router_mgmt_key");
      } finally {
        migrated.close();
      }
    } finally {
      env.restore();
    }
  });

  it("leaves a store ahead of version 3 uncopied and preserves its recorded version while serving lookups", () => {
    const env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    process.env.PLAYER_ONE_STATE_DIR = root;
    try {
      const aheadVersion = PROVIDERS_SCHEMA_VERSION + 1;
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT,
          enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT, position INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER, updated_by TEXT
        );
        CREATE INDEX idx_providers_position ON providers(position);
        CREATE TABLE providers_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      `);
      db.prepare(
        `INSERT INTO providers (id, type, base_url, enabled, discovery, meta_json, position)
         VALUES ('cliproxy-ahead', 'cliproxy', 'https://router.example.test', 1, 1, ?, 0)`,
      ).run(JSON.stringify({ routerPanel: { managementKeyVaultItemId: "v-ahead-1" } }));
      db.prepare(`INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', ?)`).run(
        String(aheadVersion),
      );
      db.close();

      expect(findProvidersByRouterManagementKey("v-ahead-1").map((p) => p.id)).toEqual(["cliproxy-ahead"]);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        store: "providers",
        recorded: String(aheadVersion),
        expected: PROVIDERS_SCHEMA_VERSION,
        readable: true,
      });
      expect(listPreMigrationCopies(path.join(root, PRE_MIGRATION_COPY_DIRNAME), "providers.db")).toEqual([]);

      closeProvidersStore();
      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const version = after
          .prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`)
          .get() as { value_json: string };
        expect(JSON.parse(version.value_json)).toBe(aheadVersion);
      } finally {
        after.close();
      }
    } finally {
      env.restore();
    }
  });
});
