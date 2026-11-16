/**
 * The machines table arriving on a fresh database and on one that was already
 * running: schema version 63, chained after locks (62).
 *
 * The upgrade starts from the previous version WITH ROWS IN IT, built by
 * running the real migration and taking away only what this version adds, so
 * the test measures the upgrade a running instance takes, not a fresh boot.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

// Built from parts so this file holds no private key block for the secret scan to flag.
const PEM_BEGIN = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");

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

function insertMachine(db: DatabaseSync, over: Record<string, unknown> = {}): void {
  const row = {
    name: "runner-host",
    kind: "ssh",
    host: "build.example.com",
    port: 22,
    user: "deploy",
    key_ref: "vault:abc123",
    created_by: "main",
    created_at: 1,
    updated_by: "main",
    updated_at: 1,
    ...over,
  };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO machines (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...Object.values(row),
  );
}

describe("the character sets the table holds an address to", () => {
  it("refuses a host, user or key reference outside what the boundary admits, so a raw insert cannot put a shell word in", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      const hosts = [
        "a b",
        "A.example",
        "x';id;'",
        "host/path",
        "h;x",
        "$(id)",
        ".a",
        "a.",
        "a..b",
        "-x",
        "é.example",
        "a\nb",
        "a`b`",
      ];
      for (const [i, host] of hosts.entries()) {
        expect(() => insertMachine(db, { name: `h${i}`, host }), JSON.stringify(host)).toThrow(/CHECK/);
      }
      const users = ["x'y", "1abc", "a b", "a;b", "x$", "-x", "a@b", ".a", "é", "a\nb", "u".repeat(65)];
      for (const [i, user] of users.entries()) {
        expect(() => insertMachine(db, { name: `u${i}`, user }), JSON.stringify(user)).toThrow(/CHECK/);
      }
      const refs = [
        "vault:a}' ;evil;'",
        "vault:",
        "vault:{id}",
        "vault:-a",
        "vault:a b",
        "vault:a;b",
        "vault:a'b",
        "vault:é",
        `vault:${"a".repeat(129)}`,
        "VAULT:abc",
        "vault",
        "ref",
      ];
      for (const [i, key_ref] of refs.entries()) {
        expect(() => insertMachine(db, { name: `k${i}`, key_ref }), JSON.stringify(key_ref)).toThrow(/CHECK/);
      }
      insertMachine(db, { name: "ok-1", host: "2001:db8::1", user: "build.user", key_ref: "vault:abc_1-2" });
      insertMachine(db, {
        name: "ok-2",
        host: "xn--mnchen-3ya.example",
        user: "_apt",
        key_ref: `vault:${"a".repeat(128)}`,
      });
      insertMachine(db, {
        name: "ok-3",
        host: "192.168.0.1",
        user: "A",
        key_ref: "vault:3f2a9c0e-1d4b-4e6a-8f7c-0123456789ab",
      });
      expect(db.prepare("SELECT COUNT(*) AS count FROM machines").get()).toEqual({ count: 3 });
    } finally {
      db.close();
    }
  });
});

describe("the schema version", () => {
  it("is a named constant chained after locks, never a literal, so the next table chains after it", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const MACHINES_SCHEMA_VERSION = LOCKS_SCHEMA_VERSION \+ 1;/);
    // The next table chains after this one: seat keys (64, `seat-keys.migration.test.ts`).
    expect(source).toMatch(/const SEAT_KEYS_SCHEMA_VERSION = MACHINES_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const LOCKS_SCHEMA_VERSION = TEAMS_SCHEMA_VERSION \+ 1;/);
  });
});

describe("the machines table", () => {
  it("is schema version 63, chained after locks, and on a fresh database with its columns", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(PLAYER_ONE_DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(63);
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      expect(tableNames(db)).toEqual(expect.arrayContaining(["locks", "machines"]));
      const columns = (db.prepare("PRAGMA table_info(machines)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(columns).toEqual([
        "name",
        "kind",
        "host",
        "port",
        "user",
        "key_ref",
        "setup_json",
        "room_json",
        "notes",
        "created_by",
        "created_at",
        "updated_by",
        "updated_at",
      ]);
    } finally {
      db.close();
    }
  });

  it("arrives on a database that was already running, and a second boot keeps its rows", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE machines");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      const projects = db.prepare("SELECT * FROM projects ORDER BY id").all();
      expect(tableNames(db)).not.toContain("machines");

      migratePlayerOneDb(db);
      expect(tableNames(db)).toContain("machines");
      expect(schemaVersion(db)).toEqual({ value: String(PLAYER_ONE_DB_SCHEMA_VERSION) });
      expect(db.prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(projects);

      insertMachine(db);
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT name, kind, host, port FROM machines").all()).toEqual([
        { name: "runner-host", kind: "ssh", host: "build.example.com", port: 22 },
      ]);
    } finally {
      db.close();
    }
  });

  it("holds no row of its own: the installation's own machine is a constant, so a fresh table is empty", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT COUNT(*) AS count FROM machines").get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it("refuses a kind, name, port or reference outside the contract, and a half-described server", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      expect(() => insertMachine(db, { name: "a", kind: "paired" })).toThrow(/CHECK/);
      for (const name of [
        "Box",
        "-box",
        "a b",
        "a_b",
        "a.b",
        "",
        "box\n",
        "kK",
        "x".repeat(33),
        "damaged-1",
        "damaged-42x",
      ]) {
        expect(() => insertMachine(db, { name })).toThrow(/CHECK/);
      }
      expect(() => insertMachine(db, { name: "p0", port: 0 })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "p1", port: 65_536 })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "h1", host: "-oProxyCommand=x" })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "u1", user: "a@b" })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "u2", user: "-x" })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "k1", key_ref: PEM_BEGIN })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "n1", host: null })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "n2", kind: "local" })).toThrow(/CHECK/);
      expect(() => insertMachine(db, { name: "j1", setup_json: "{not json" })).toThrow(/CHECK/);
      insertMachine(db, { name: "box" });
      expect(() => insertMachine(db, { name: "box" })).toThrow(/UNIQUE|PRIMARY/);
      // Only the one row named local is the local machine, and no server may take the name.
      expect(() => insertMachine(db, { name: "local" })).toThrow(/CHECK/);
      expect(() =>
        insertMachine(db, { name: "other", kind: "local", host: null, port: null, user: null, key_ref: null }),
      ).toThrow(/CHECK/);
      insertMachine(db, { name: "local", kind: "local", host: null, port: null, user: null, key_ref: null });
      expect(db.prepare("SELECT COUNT(*) AS count FROM machines").get()).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });
});
