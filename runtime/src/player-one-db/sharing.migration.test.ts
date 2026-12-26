/**
 * The sharing tables arriving on a database that already holds rows: schema
 * version 57, chained after the late sends (56).
 *
 * Eight new tables and nothing else. The starting point is the previous
 * version WITH A ROW IN IT, built by running the real migration and taking
 * away only what this version adds, so the test measures the upgrade a
 * running instance takes, not a fresh boot.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";
import { SHARE_KIND_TABLE_NAMES } from "./share-kinds-schema.js";
import { SHARE_TABLE_NAMES } from "./share-schema.js";

// Children first, so a drop never trips a reference: the share kinds' tables
// (schema 58) hang off `shares` and go before it.
const DROP_ORDER = [...SHARE_KIND_TABLE_NAMES, ...SHARE_TABLE_NAMES.toReversed()];

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  for (const table of DROP_ORDER) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
  );
  db.prepare(
    `INSERT INTO a2a_published_agents (publication_id, host_peer_id, host_agent_id, created_at, updated_at)
     VALUES ('pub-1', 'peer-1', 'general', 1, 2)`,
  ).run();
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function insertShare(db: DatabaseSync, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    local_id: "s-1",
    share_id: "s-1",
    kind: "files",
    role: "owner",
    state: "active",
    name: "Agreement",
    agent_id: "general",
    owner_key_id: "key-a",
    owner_public_key: "pk-a",
    owner_address: "https://a.example",
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO shares (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(
    ...(Object.values(row) as Array<string | number | null>),
  );
}

function insertDocument(db: DatabaseSync, filename: string, nameKey: string): void {
  db.prepare(
    `INSERT INTO share_documents (share_local_id, filename, name_key, state, added_by_participant_id, created_at, updated_at)
     VALUES ('s-1', ?, ?, 'on', 'p-owner', 1, 1)`,
  ).run(filename, nameKey);
}

describe("adding the sharing tables to a database that was already running", () => {
  it("brings back the eight tables, keeps the existing row and moves the version", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      for (const table of SHARE_TABLE_NAMES) {
        expect(tableNames(db), table).not.toContain(table);
      }
      const before = db.prepare("SELECT * FROM a2a_published_agents WHERE publication_id = 'pub-1'").get();

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT * FROM a2a_published_agents WHERE publication_id = 'pub-1'").get()).toEqual(before);
      for (const table of SHARE_TABLE_NAMES) {
        expect(tableNames(db), table).toContain(table);
      }
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
    } finally {
      db.close();
    }
  });

  it("adds the announcement's answer to sends that were already there, and keeps them", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertShare(db);
      db.exec("ALTER TABLE share_sends DROP COLUMN announce_answer");
      db.exec(
        `INSERT INTO share_sends (share_local_id, send_id, sender_participant_id, direction, filename, sha256, size_bytes, state, created_at, updated_at)
         VALUES ('s-1', 'send-1', 'p-1', 'received', 'a.md', 'hash', 1, 'arrived', 1, 1)`,
      );

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT send_id, state, announce_answer FROM share_sends").all()).toEqual([
        { send_id: "send-1", state: "arrived", announce_answer: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("brings the kept messages and the answer to a database already at this version", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE share_messages_kept; ALTER TABLE share_sends DROP COLUMN announce_answer;");

      migratePlayerOneDb(db);

      expect(tableNames(db)).toContain("share_messages_kept");
      expect(() => db.prepare("SELECT announce_answer FROM share_sends").all()).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("adds the kept line's entry to words that were already kept, and keeps them", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      insertShare(db);
      db.exec("ALTER TABLE share_messages_kept DROP COLUMN entry_json");
      db.exec(
        `INSERT INTO share_messages_kept (idempotency_key, share_local_id, local_session_key, text, provenance_json, created_at)
         VALUES ('k-1', 's-1', 'agent:main:main', 'hello', '{}', 1)`,
      );

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT idempotency_key, text, entry_json FROM share_messages_kept").all()).toEqual([
        { idempotency_key: "k-1", text: "hello", entry_json: null },
      ]);
    } finally {
      db.close();
    }
  });

  it("changes nothing on a second boot", () => {
    const db = freshDb();
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);
      insertShare(db);
      const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
      const rows = db.prepare("SELECT * FROM shares").all();

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
      expect(db.prepare("SELECT * FROM shares").all()).toEqual(rows);
    } finally {
      db.close();
    }
  });
});

describe("the sharing tables refuse what the store must never hold", () => {
  function migrated(): DatabaseSync {
    const db = freshDb();
    migratePlayerOneDb(db);
    return db;
  }

  it.each([
    ["kind", { kind: "folder" }],
    ["role", { role: "guest" }],
    ["state", { state: "paused" }],
    ["show_presence", { show_presence: 2 }],
    ["link_generation", { link_generation: -1 }],
  ])("a share with an unknown %s is refused by its CHECK", (_column, overrides) => {
    const db = migrated();
    try {
      expect(() => insertShare(db, overrides)).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it("refuses a second share holding the same link digest", () => {
    const db = migrated();
    try {
      insertShare(db, { link_digest: "d-1" });
      expect(() => insertShare(db, { local_id: "s-2", share_id: "s-2", link_digest: "d-1" })).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });

  it("lets two rows carry one share id under different owner keys and refuses two under one owner key", () => {
    const db = migrated();
    try {
      insertShare(db, { local_id: "m-1", share_id: "wire-1", role: "member", owner_key_id: "key-a" });
      insertShare(db, { local_id: "m-2", share_id: "wire-1", role: "member", owner_key_id: "key-b" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM shares WHERE share_id = 'wire-1'").get()).toEqual({ n: 2 });
      expect(() =>
        insertShare(db, { local_id: "m-3", share_id: "wire-1", role: "member", owner_key_id: "key-a" }),
      ).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });

  it("refuses a second document whose folded name equals another's", () => {
    const db = migrated();
    try {
      insertShare(db);
      insertDocument(db, "Agreement.md", "agreement.md");
      expect(() => insertDocument(db, "agreement.md", "agreement.md")).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });

  it.each([
    [
      "state",
      "INSERT INTO share_documents (share_local_id, filename, name_key, state, added_by_participant_id, created_at, updated_at) VALUES ('s-1', 'a.md', 'a.md', 'maybe', 'p', 1, 1)",
    ],
    [
      "direction",
      "INSERT INTO share_sends (share_local_id, send_id, sender_participant_id, direction, filename, sha256, size_bytes, state, created_at, updated_at) VALUES ('s-1', 'x', 'p', 'sideways', 'a.md', 'h', 1, 'sent', 1, 1)",
    ],
    [
      "send state",
      "INSERT INTO share_sends (share_local_id, send_id, sender_participant_id, direction, filename, sha256, size_bytes, state, created_at, updated_at) VALUES ('s-1', 'x', 'p', 'sent', 'a.md', 'h', 1, 'restored', 1, 1)",
    ],
    [
      "request state",
      "INSERT INTO share_requests (request_id, share_local_id, link_generation, asker_key_id, asker_public_key, asker_address, profile_json, agent_json, state, created_at, updated_at) VALUES ('r', 's-1', 0, 'k', 'pk', 'https://b.example', '{}', '{}', 'maybe', 1, 1)",
    ],
  ])("refuses an unknown %s by its CHECK", (_label, sql) => {
    const db = migrated();
    try {
      insertShare(db);
      expect(() => db.exec(sql)).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it("keys the Always rows on chat, share and sender", () => {
    const db = migrated();
    try {
      insertShare(db);
      insertShare(db, { local_id: "s-2", share_id: "s-2" });
      const insert = db.prepare(
        `INSERT INTO share_chat_wake (local_session_key, share_local_id, sender_instance_key, always, updated_at)
         VALUES ('chat', ?, '*', 1, 1)`,
      );
      insert.run("s-1");
      insert.run("s-2");
      expect(() => insert.run("s-1")).toThrow(/UNIQUE|PRIMARY KEY/);
    } finally {
      db.close();
    }
  });

  it("deletes a share's children with it", () => {
    const db = migrated();
    try {
      insertShare(db);
      insertDocument(db, "a.md", "a.md");
      db.exec(
        `INSERT INTO share_roster (share_local_id, participant_id, key_id, public_key, address, profile_json, agent_json, joined_at)
         VALUES ('s-1', 'p-1', 'k', 'pk', 'https://b.example', '{}', '{}', 1)`,
      );
      db.exec("DELETE FROM shares WHERE local_id = 's-1'");
      expect(db.prepare("SELECT COUNT(*) AS n FROM share_documents").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM share_roster").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
