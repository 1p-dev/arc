/**
 * When an install left the last schema whose child chats predate the
 * operator-cover mark (v4.0.74 is at `MACHINES_USER_RULE_SCHEMA_VERSION`), the
 * migration records the time once, so an older chat can be dated against it.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  INHERITED_POOL_MARK_SINCE_META_KEY,
  MACHINES_USER_RULE_SCHEMA_VERSION,
  migratePlayerOneDb,
  PLAYER_ONE_DB_SCHEMA_VERSION,
} from "./schema.js";

function markSince(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(INHERITED_POOL_MARK_SINCE_META_KEY) as
    | { value: string }
    | undefined;
  return row?.value;
}

function setStoredVersion(db: DatabaseSync, version: number): void {
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(String(version));
}

describe("the inherited-pool mark date", () => {
  it("is recorded once when an install comes from the 4.0.74 schema", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(INHERITED_POOL_MARK_SINCE_META_KEY);
      setStoredVersion(db, MACHINES_USER_RULE_SCHEMA_VERSION);

      migratePlayerOneDb(db);
      const first = markSince(db);
      expect(first).toBeDefined();
      expect(Number.isFinite(Date.parse(first ?? ""))).toBe(true);

      // A later start, and even another pass from the older version, never moves it.
      migratePlayerOneDb(db);
      setStoredVersion(db, MACHINES_USER_RULE_SCHEMA_VERSION - 3);
      migratePlayerOneDb(db);
      expect(markSince(db)).toBe(first);
    } finally {
      db.close();
    }
  });

  it("is not recorded on a fresh install", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      expect(markSince(db)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("is not recorded on an install already past that schema (4.0.75 on Dev)", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      setStoredVersion(db, MACHINES_USER_RULE_SCHEMA_VERSION + 1);
      migratePlayerOneDb(db);
      expect(markSince(db)).toBeUndefined();
      expect(PLAYER_ONE_DB_SCHEMA_VERSION).toBeGreaterThan(MACHINES_USER_RULE_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});
