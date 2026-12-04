/**
 * The provider `enabled` bit must say who changed it and when (#507).
 *
 * It was unattributable: no timestamp on the row, no audit entry, nothing in
 * the journal. "Who switched this provider off" had no answer at all.
 *
 * The reported premise was that there is a single writer. There are two, and
 * that is the whole point of these tests: `setProviderEnabled` is the
 * operator's own switch, and `upsertProvider` -- which the AUTOMATIC seeder
 * also calls -- overwrites `enabled` wholesale. Attributing only the switch
 * would answer the case nobody asks about and leave the automatic path silent,
 * which is exactly the case the question is asked about.
 *
 * So each writer is asserted separately. Dropping the stamp from one must turn
 * that writer's case red while the other stays green; a single shared
 * assertion could pass with half the fix missing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  PROVIDERS_SCHEMA_VERSION,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

describe("provider enabled attribution", () => {
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-attribution-"));
    dbPath = path.join(root, "providers.db");
    setProvidersDbPathForTests(dbPath);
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

  it("attributes the operator's own switch", () => {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "seed");
    const before = Date.now();
    setProviderEnabled("openai", false, "operator");

    const row = getProvider("openai");
    expect(row?.enabled).toBe(false);
    expect(row?.updatedBy).toBe("operator");
    expect(row?.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it("attributes the AUTOMATIC path, which is the case the question is asked about", () => {
    // `upsertProvider` overwrites `enabled` wholesale, and the seeder calls it.
    // A provider that turns itself off here is the one nobody can explain.
    const before = Date.now();
    upsertProvider({ id: "xai", type: "xai", enabled: false, discovery: false }, "seed");

    const row = getProvider("xai");
    expect(row?.enabled).toBe(false);
    expect(row?.updatedBy).toBe("seed");
    expect(row?.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it("records the latest writer, not the first", () => {
    upsertProvider({ id: "google", type: "google", enabled: true, discovery: false }, "seed");
    expect(getProvider("google")?.updatedBy).toBe("seed");

    setProviderEnabled("google", false, "operator");
    expect(getProvider("google")?.updatedBy).toBe("operator");
  });

  it("distinguishes the connect path from a seed", () => {
    upsertProvider({ id: "moonshot", type: "moonshot", enabled: true, discovery: false }, "connect");
    expect(getProvider("moonshot")?.updatedBy).toBe("connect");
  });
});

describe("providers.db schema 1 -> 2 migration", () => {
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-schema-"));
    dbPath = path.join(root, "providers.db");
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

  /** A store exactly as an older build left it: schema 1, no attribution columns. */
  function writeSchema1Store(): void {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE providers (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT, position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE providers_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    `);
    db.prepare(`INSERT INTO providers (id, type, enabled, discovery, position) VALUES ('legacy','openai',0,0,0)`).run();
    db.prepare(`INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', '1')`).run();
    db.close();
  }

  it("RUNS on a store recorded at version 1", () => {
    // The failure this pins: a migration whose version does not move never
    // executes, and ships as a fix that silently does nothing -- which is how
    // the defect it fixes behaved. Assert the version actually moved AND that
    // the columns exist, because either alone can pass while the other is wrong.
    writeSchema1Store();
    setProvidersDbPathForTests(dbPath);

    // Opening the store runs migrate().
    expect(getProvider("legacy")).toBeDefined();

    closeProvidersStore();
    const db = new DatabaseSync(dbPath);
    const version = db.prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`).get() as {
      value_json: string;
    };
    const columns = (db.prepare(`PRAGMA table_info(providers)`).all() as Array<{ name: string }>).map((c) => c.name);
    db.close();

    expect(JSON.parse(version.value_json)).toBe(PROVIDERS_SCHEMA_VERSION);
    expect(JSON.parse(version.value_json)).toBeGreaterThanOrEqual(2);
    expect(columns).toContain("updated_at");
    expect(columns).toContain("updated_by");
  });

  it("leaves a pre-existing row unattributed rather than inventing a date", () => {
    // NULL honestly means "changed before we recorded this". Backfilling would
    // be a fabricated claim about an operator decision, which is the thing the
    // column exists to prevent.
    writeSchema1Store();
    setProvidersDbPathForTests(dbPath);

    const row = getProvider("legacy");
    expect(row?.enabled).toBe(false);
    expect(row?.updatedAt).toBeUndefined();
    expect(row?.updatedBy).toBeUndefined();
  });

  it("attributes a legacy row as soon as it is written again", () => {
    writeSchema1Store();
    setProvidersDbPathForTests(dbPath);

    setProviderEnabled("legacy", true, "operator");
    const row = getProvider("legacy");
    expect(row?.updatedBy).toBe("operator");
    expect(row?.updatedAt).toBeTypeOf("number");
  });

  it("is safe to open twice: ADD COLUMN is not idempotent on its own", () => {
    writeSchema1Store();
    setProvidersDbPathForTests(dbPath);
    expect(getProvider("legacy")).toBeDefined();
    closeProvidersStore();
    // A second open must not throw "duplicate column name".
    expect(() => getProvider("legacy")).not.toThrow();
  });
});
