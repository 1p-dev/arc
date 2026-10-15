/**
 * The transfer table arriving on a database that already holds A2A rows.
 *
 * WHY THIS FILE EXISTS. A new table is the easy half of a migration and the
 * half that still goes wrong: a fresh database gets everything from one
 * `CREATE TABLE` and proves nothing about an instance that has been running for
 * weeks. The only thing that catches a migration which drops, renames or
 * re-creates what is already there is a database built the OLD way WITH ROWS IN
 * IT, and then migrated -- which is what this does.
 *
 * Four properties: the existing A2A rows survive byte for byte, the new table is
 * there with the shape the store expects, the schema version moved, and a second
 * boot changes nothing.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

/**
 * A database at the version before this one, WITH ROWS IN IT.
 *
 * Built by running the real migration and then removing only what this version
 * adds, rather than by hand-writing the previous DDL. The A2A tables have been
 * migrated eleven times and a hand-written copy of them would be a guess about
 * somebody else's shape that goes stale the moment they move again -- and a
 * guess that is WRONG makes this file fail for a reason that has nothing to do
 * with what it checks. What matters to the case is only that the database is
 * populated and does not have the new table, and both of those are asserted
 * below rather than assumed.
 */
function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  db.exec("DROP TABLE IF EXISTS a2a_file_transfers");
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
  );
  db.prepare(
    `INSERT INTO a2a_peers (peer_id, key_id, public_key, is_self, created_at, updated_at)
     VALUES ('peer-1', 'key-1', 'pk-1', 0, 1700000000000, 1700000000000)`,
  ).run();
  db.prepare(
    `INSERT INTO a2a_tasks (task_key, context_key, grant_id, peer_task_id, state, created_at, updated_at)
     VALUES ('grant-1:task-1', 'grant-1:ctx-1', 'grant-1', 'task-1', 'working', 1700000000000, 1700000000500)`,
  ).run();
}

type Row = Record<string, unknown>;

function columnsOf(db: DatabaseSync, table: string): Map<string, { notnull: number; type: string }> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    type: string;
    notnull: number;
  }>;
  return new Map(rows.map((row) => [row.name, { notnull: row.notnull, type: row.type }]));
}

describe("adding the file-transfer table to a database that was already running", () => {
  it("keeps every existing A2A row and creates the new table beside them", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedPreviousVersion(db);
      // The control: the table genuinely is not there before the migration, so
      // the case below measures a change rather than a database that always had it.
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'a2a_file_transfers'").all()).toEqual([]);
      const peerBefore = db.prepare("SELECT * FROM a2a_peers WHERE peer_id = 'peer-1'").get() as Row;
      const taskBefore = db.prepare("SELECT * FROM a2a_tasks WHERE task_key = 'grant-1:task-1'").get() as Row;
      expect(peerBefore).toBeDefined();

      migratePlayerOneDb(db);

      // Byte for byte. A new table that cost an instance its peers or its tasks
      // would be a worse defect than the one it exists to fix.
      expect(db.prepare("SELECT * FROM a2a_peers WHERE peer_id = 'peer-1'").get()).toEqual(peerBefore);
      expect(db.prepare("SELECT * FROM a2a_tasks WHERE task_key = 'grant-1:task-1'").get()).toEqual(taskBefore);
      expect(db.prepare("SELECT count(*) AS n FROM a2a_file_transfers").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("gives the new table the shape the store writes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);

      const columns = columnsOf(db, "a2a_file_transfers");
      // The identity and the facts a resume cannot work without. Asserted by
      // name because the store reads them by name, and a column silently
      // renamed in one place is the defect a fresh-database test cannot see.
      for (const required of [
        "transfer_key",
        "grant_id",
        "context_key",
        "local_session_key",
        "direction",
        "content_grant_id",
        "sha256",
        "length_bytes",
        "state",
        "attempts",
        "next_attempt_at",
        "notice_key",
        "notified_state",
        "receipt_at",
      ]) {
        expect(columns.has(required), required).toBe(true);
      }
      // The ones a row cannot be written without, because every one of them is
      // needed to say anything true about the transfer afterwards.
      for (const required of ["grant_id", "context_key", "local_session_key", "direction", "state", "notice_key"]) {
        expect(columns.get(required)?.notnull, required).toBe(1);
      }
      // And the ones that are legitimately absent on one half or the other: an
      // outbound row publishes nothing locally and has no destination.
      for (const optional of ["destination_workspace_id", "published_path", "failure_reason", "uri"]) {
        expect(columns.get(optional)?.notnull, optional).toBe(0);
      }

      // A row really can be written and read back, which a column list alone
      // does not establish.
      db.prepare(
        `INSERT INTO a2a_file_transfers (
           transfer_key, grant_id, context_key, local_session_key, direction,
           content_grant_id, sha256, length_bytes, state, attempts, notice_key,
           created_at, updated_at
         ) VALUES ('grant-1:a2a_share:abc', 'grant-1', 'grant-1:ctx-1', 'agent:general', 'inbound',
                   'a2a_share', 'abc', 1024, 'offered', 0, 'notice-1', 1, 1)`,
      ).run();
      expect(db.prepare("SELECT count(*) AS n FROM a2a_file_transfers").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("moves the schema version and is a no-op on the second boot", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);
      const version = db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get() as
        | { value: string }
        | undefined;
      // Read from the exported constant rather than restated: the chain in
      // `schema.ts` is the one owner of the number, and a literal here goes
      // stale on the next migration and reads as somebody else's regression.
      expect(Number(version?.value)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);

      db.prepare(
        `INSERT INTO a2a_file_transfers (
           transfer_key, grant_id, context_key, local_session_key, direction,
           content_grant_id, sha256, length_bytes, state, attempts, notice_key,
           created_at, updated_at
         ) VALUES ('grant-1:a2a_share:abc', 'grant-1', 'grant-1:ctx-1', 'agent:general', 'inbound',
                   'a2a_share', 'abc', 1024, 'downloading', 1, 'notice-1', 1, 1)`,
      ).run();
      const before = db.prepare("SELECT * FROM a2a_file_transfers").all();

      migratePlayerOneDb(db);

      // A second boot must not re-create the table and lose what is in it.
      expect(db.prepare("SELECT * FROM a2a_file_transfers").all()).toEqual(before);
    } finally {
      db.close();
    }
  });
});
