/**
 * The locks table arriving on a fresh database and on one that was already
 * running: schema version 62, chained after teams (61).
 *
 * The upgrade starts from the previous version WITH ROWS IN IT, built by
 * running the real migration and taking away only what this version adds, so
 * the test measures the upgrade a running instance takes, not a fresh boot.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function schemaVersion(db: DatabaseSync): unknown {
  return db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get();
}

function insertLock(db: DatabaseSync, over: Record<string, unknown> = {}): void {
  const row = {
    id: "c1",
    resource: "test-runner",
    kind: "exclusive",
    seats: null,
    state: "held",
    session_key: "agent:main:a",
    agent_id: "main",
    reason: "lint",
    wake_mode: "wake",
    ttl_ms: 60_000,
    expires_at: 1,
    notice: null,
    created_at: 1,
    updated_at: 1,
    ...over,
  };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO locks (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...Object.values(row),
  );
}

describe("the locks table", () => {
  it("is on a fresh database with its queue and session indexes, at the current schema", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      const columns = (db.prepare("PRAGMA table_info(locks)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).toEqual([
        "id",
        "resource",
        "kind",
        "seats",
        "state",
        "session_key",
        "agent_id",
        "arc_team",
        "task",
        "reason",
        "wake_mode",
        "ttl_ms",
        "expires_at",
        "granted_at",
        "ended_at",
        "end_reason",
        "end_note",
        "notice",
        "created_at",
        "updated_at",
        "start_by",
        "wait_until",
        "passed_over",
        "passed_over_at",
      ]);
      const indexes = (db.prepare("PRAGMA index_list(locks)").all() as Array<{ name: string }>).map((i) => i.name);
      expect(indexes).toEqual(expect.arrayContaining(["idx_locks_resource_state", "idx_locks_one_live_claim"]));
    } finally {
      db.close();
    }
  });

  it("arrives on a database that was already running, and a second boot keeps its rows", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE locks");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      const projects = db.prepare("SELECT * FROM projects ORDER BY id").all();
      expect(tableNames(db)).not.toContain("locks");

      migratePlayerOneDb(db);
      expect(tableNames(db)).toContain("locks");
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      expect(db.prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(projects);

      insertLock(db);
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT id, resource, state FROM locks").all()).toEqual([
        { id: "c1", resource: "test-runner", state: "held" },
      ]);
    } finally {
      db.close();
    }
  });

  it("refuses a kind, state, wake mode, seat count or notice outside the contract", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(() => insertLock(db, { id: "k", kind: "both" })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "s", state: "stolen" })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "w", wake_mode: "shout" })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "n", seats: 0 })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "o", notice: "claimed" })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "r", resource: "" })).toThrow(/CHECK/);
      expect(() => insertLock(db, { id: "x", seats: 2 })).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it("holds one live claim per session on a resource, and any number of ended ones", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertLock(db, { id: "live" });
      expect(() => insertLock(db, { id: "again", state: "waiting" })).toThrow(/UNIQUE/);
      insertLock(db, { id: "old-1", state: "ended" });
      insertLock(db, { id: "old-2", state: "ended" });
      insertLock(db, { id: "other", session_key: "agent:main:b" });
      expect(db.prepare("SELECT COUNT(*) AS count FROM locks").get()).toEqual({ count: 4 });
    } finally {
      db.close();
    }
  });
});
