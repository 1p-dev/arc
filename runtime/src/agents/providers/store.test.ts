import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { registerLogTransport, setLoggerOverride } from "../../logging/logger.js";
import {
  listPreMigrationCopies,
  PRE_MIGRATION_COPY_DIRNAME,
  PRE_MIGRATION_COPY_EVENT,
} from "../../player-one-db/pre-migration-copy.js";
import {
  closeProvidersStore,
  countProviders,
  deleteProvider,
  getProvider,
  PROVIDERS_SCHEMA_VERSION,
  providersStoreRevision,
  readProviders,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

describe("providers store", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-store-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("round-trips a full provider record (point read + list)", () => {
    upsertProvider(
      {
        id: "cloud-ollama",
        type: "cloud-ollama",
        baseUrl: "https://ollama.com",
        api: "ollama",
        enabled: true,
        discovery: false,
        meta: { label: "Cloud Ollama" },
      },
      "operator",
    );

    expect(getProvider("cloud-ollama")).toEqual({
      id: "cloud-ollama",
      type: "cloud-ollama",
      baseUrl: "https://ollama.com",
      api: "ollama",
      enabled: true,
      discovery: false,
      meta: { label: "Cloud Ollama" },
      position: 0,
      // #507: every write records who made it and when.
      updatedAt: expect.any(Number),
      updatedBy: "operator",
    });
    expect(readProviders()).toHaveLength(1);
    expect(getProvider("missing")).toBeUndefined();
  });

  it("preserves booleans, omits empty optionals, and appends new providers last", () => {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator"); // pos 0
    upsertProvider(
      {
        id: "vllm-local",
        type: "vllm",
        baseUrl: "http://127.0.0.1:8000",
        enabled: true,
        discovery: true,
      },
      "operator",
    ); // pos 1

    const vllm = getProvider("vllm-local");
    expect(vllm?.discovery).toBe(true);
    expect(vllm?.position).toBe(1);
    expect(vllm?.api).toBeUndefined();
    expect(vllm?.meta).toBeUndefined();
    // A type-default-connection provider stores null base_url -> undefined.
    expect(getProvider("anthropic")?.baseUrl).toBeUndefined();
    expect(readProviders().map((p) => p.id)).toEqual(["anthropic", "vllm-local"]);
  });

  it("upsert replaces an existing row", () => {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
    expect(getProvider("openai")?.enabled).toBe(false);
    expect(countProviders()).toBe(1);
  });

  it("toggles enabled, and a changed provider keeps the place it was added at", () => {
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "b", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "c", type: "google", enabled: true, discovery: false }, "operator");

    setProviderEnabled("b", false, "operator");
    expect(getProvider("b")?.enabled).toBe(false);

    // The only order a provider row has is the order it was added in: an upsert
    // never moves it, and nothing else writes it. The operator's order is the
    // routing store's providerOrder.
    upsertProvider({ id: "a", type: "openai", enabled: false, discovery: false }, "operator");
    expect(readProviders().map((p) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("deletes a provider", () => {
    upsertProvider({ id: "x", type: "openai", enabled: true, discovery: false }, "operator");
    expect(countProviders()).toBe(1);
    deleteProvider("x");
    expect(countProviders()).toBe(0);
    expect(getProvider("x")).toBeUndefined();
  });

  it("bumps the revision on every mutation", () => {
    const r0 = providersStoreRevision();
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    const r1 = providersStoreRevision();
    expect(r1).toBeGreaterThan(r0);
    setProviderEnabled("a", false, "operator");
    expect(providersStoreRevision()).toBeGreaterThan(r1);
  });

  it("reads empty on a fresh store", () => {
    expect(readProviders()).toEqual([]);
    expect(countProviders()).toBe(0);
    expect(providersStoreRevision()).toBeGreaterThanOrEqual(0);
  });

  it("does not recursively reopen or recopy providers.db when pre-migration logging re-enters readProviders", () => {
    const dbPath = path.join(root, "providers.db");
    const sqlite = requireNodeSqlite();
    const seedDb = new sqlite.DatabaseSync(dbPath);
    try {
      seedDb.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          base_url TEXT,
          api TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          discovery INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT,
          position INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER,
          updated_by TEXT
        );
        CREATE TABLE providers_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL
        );
        INSERT INTO providers (id, type, enabled, discovery, position)
          VALUES ('anthropic', 'anthropic', 1, 0, 0);
        INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', '2');
      `);
    } finally {
      seedDb.close();
    }

    let copyEvents = 0;
    let reentered = false;
    setLoggerOverride({ level: "info", file: path.join(root, "test.log") });
    const unregister = registerLogTransport((record) => {
      const rendered = JSON.stringify(record);
      if (!rendered.includes(PRE_MIGRATION_COPY_EVENT)) {
        return;
      }
      copyEvents += 1;
      // Guard against infinite recursion in the test itself if the store guard regresses.
      if (copyEvents <= 3) {
        reentered = true;
        expect(readProviders()).toEqual([]);
      }
    });
    try {
      const providers = readProviders();
      expect(reentered).toBe(true);
      expect(copyEvents).toBe(1);
      expect(providers.map((p) => p.id)).toEqual(["anthropic"]);
      expect(listPreMigrationCopies(path.join(root, PRE_MIGRATION_COPY_DIRNAME), "providers.db")).toHaveLength(1);

      const verifyDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = verifyDb.prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`).get() as
          | { value_json: string }
          | undefined;
        expect(Number(row?.value_json)).toBe(PROVIDERS_SCHEMA_VERSION);
      } finally {
        verifyDb.close();
      }
    } finally {
      unregister();
      setLoggerOverride(null);
    }
  });
});
