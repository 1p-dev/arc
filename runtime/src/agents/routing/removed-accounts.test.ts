import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  forgetRemovedAccounts,
  isRemovedAccount,
  readRemovedAccounts,
  recordRemovedAccounts,
  removedAccountOf,
} from "./removed-accounts.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./store.js";

let tempDir = "";
let dbFile = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "routing-removed-accounts-"));
  dbFile = join(tempDir, "routing.db");
  setRoutingDbPathForTests(dbFile);
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("removed_accounts record", () => {
  it("records a removal, reads it only while the account is missing, and overwrites a later removal", () => {
    expect(recordRemovedAccounts(["anthropic:work", " anthropic:work ", ""], "operator", 1000)).toBe(1);
    expect(readRemovedAccounts().get("anthropic:work")).toEqual({
      profileId: "anthropic:work",
      removedAt: 1000,
      cause: "operator",
    });
    // Missing from the store: removed.
    expect(removedAccountOf("anthropic:work", new Set())).toMatchObject({ cause: "operator" });
    // Stored again under the same id: present, whatever the record says.
    expect(isRemovedAccount("anthropic:work", new Set(["anthropic:work"]))).toBe(false);
    expect(isRemovedAccount("anthropic:work", (id) => id === "anthropic:work")).toBe(false);

    expect(recordRemovedAccounts(["anthropic:work"], "provider-disconnect", 2000)).toBe(1);
    expect(readRemovedAccounts().get("anthropic:work")).toMatchObject({
      removedAt: 2000,
      cause: "provider-disconnect",
    });

    expect(forgetRemovedAccounts(["anthropic:work"])).toBe(1);
    expect(isRemovedAccount("anthropic:work", new Set())).toBe(false);
  });

  it("never reads a missing account with no row as removed", () => {
    recordRemovedAccounts(["anthropic:other"], "operator");
    expect(isRemovedAccount("anthropic:stripped-by-a-cli", new Set())).toBe(false);
  });

  it("creates the table on an empty database", () => {
    expect(readRemovedAccounts().size).toBe(0);
    closeRoutingStore();
    const db = new (requireNodeSqlite().DatabaseSync)(dbFile);
    try {
      const columns = (db.prepare("PRAGMA table_info(removed_accounts)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      expect(columns).toEqual(["profile_id", "removed_at", "cause"]);
    } finally {
      db.close();
    }
  });

  it("adds the table to an existing database made before it, keeping its rows", () => {
    // A routing.db as the previous image leaves it: schema version 2, other tables, no removed_accounts.
    closeRoutingStore();
    const db = new (requireNodeSqlite().DatabaseSync)(dbFile);
    db.exec(`
      CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO routing_settings (key, value_json) VALUES ('schema_version', '2');
      CREATE TABLE migrated_profiles (old_profile_id TEXT PRIMARY KEY, new_profile_id TEXT NOT NULL, migrated_at INTEGER NOT NULL);
      INSERT INTO migrated_profiles VALUES ('cliproxy:a1', 'anthropic:via:cliproxy:a1', 1);
    `);
    db.close();
    setRoutingDbPathForTests(dbFile);

    expect(recordRemovedAccounts(["anthropic:work"], "router-dropped", 5)).toBe(1);
    expect(readRemovedAccounts().get("anthropic:work")).toMatchObject({ cause: "router-dropped" });
    closeRoutingStore();
    const after = new (requireNodeSqlite().DatabaseSync)(dbFile);
    try {
      expect(after.prepare("SELECT value_json FROM routing_settings WHERE key = 'schema_version'").get()).toEqual({
        value_json: "2",
      });
      expect(after.prepare("SELECT COUNT(*) AS n FROM migrated_profiles").get()).toEqual({ n: 1 });
    } finally {
      after.close();
    }
  });

  it("ignores rows with an unknown cause (a later image's) instead of reading them as removed", () => {
    recordRemovedAccounts(["anthropic:work"], "operator");
    closeRoutingStore();
    const db = new (requireNodeSqlite().DatabaseSync)(dbFile);
    db.prepare("UPDATE removed_accounts SET cause = 'something-new'").run();
    db.close();
    setRoutingDbPathForTests(dbFile);
    expect(isRemovedAccount("anthropic:work", new Set())).toBe(false);
  });
});
