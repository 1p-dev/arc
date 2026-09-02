import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  onStoreSchemaUnknown,
  resetStoreSchemaUnknownListenersForTest,
  type StoreSchemaUnknownEvent,
} from "../store-open-events.js";
import { closeProvidersStore, countProviders, setProvidersDbPathForTests } from "./store.js";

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
    expect(seen[0]!.expected).toBeLessThan(99);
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
});
