/**
 * The session_input_sender_watermarks table arriving on a fresh database and on
 * one upgraded from the previous 1p.db schema version, taking a pre-migration
 * copy and preserving existing queue rows (T-7e2c9a14b5f3).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { closePlayerOneDb, getPlayerOneDb, PLAYER_ONE_DB_FILENAME, setPlayerOneDbPathForTests } from "./database.js";
import { listPreMigrationCopies, PRE_MIGRATION_COPY_DIRNAME } from "./pre-migration-copy.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

describe("session_input_sender_watermarks schema migration", () => {
  it("chains its schema version after COMPACTION_REPORTS_STARTED_BY_SCHEMA_VERSION", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(
      /const SESSION_INPUT_SENDER_WATERMARKS_SCHEMA_VERSION = COMPACTION_REPORTS_STARTED_BY_SCHEMA_VERSION \+ 1;/,
    );
    // The chain moved on: composer_queue (T-1214) now ends it.
    expect(source).toMatch(
      /const SKILL_NOTE_WRITERS_SCHEMA_VERSION = SESSION_INPUT_SENDER_WATERMARKS_SCHEMA_VERSION \+ 1;/,
    );
    expect(source).toMatch(/const ARC_DIVISIONS_SCHEMA_VERSION = SKILL_NOTE_WRITERS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const SESSION_OPERATOR_LAST_SCHEMA_VERSION = ARC_DIVISIONS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const MACHINES_SEAT_LIMIT_SCHEMA_VERSION = SESSION_OPERATOR_LAST_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const COMPOSER_QUEUE_SCHEMA_VERSION = MACHINES_SEAT_LIMIT_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/export const PLAYER_ONE_DB_SCHEMA_VERSION = COMPOSER_QUEUE_SCHEMA_VERSION;/);
  });

  it("creates session_input_sender_watermarks idempotently on fresh DBs", () => {
    const db = freshDb();
    try {
      migratePlayerOneDb(db);
      migratePlayerOneDb(db);
      const cols = db.prepare("PRAGMA table_info(session_input_sender_watermarks)").all();
      expect(cols).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "session_key", notnull: 1, pk: 1 }),
          expect.objectContaining({ name: "source_session_key", notnull: 1, pk: 2 }),
          expect.objectContaining({ name: "latest_created_at", notnull: 1 }),
          expect.objectContaining({ name: "updated_at", notnull: 1 }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("upgrades from the previous 1p.db version with a pre-migration copy and keeps queued rows", () => {
    const env = captureEnv(["PLAYER_ONE_STATE_DIR"]);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-watermarks-upgrade-"));
    const dbFile = path.join(stateDir, PLAYER_ONE_DB_FILENAME);
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      setPlayerOneDbPathForTests(dbFile);
      const seeded = getPlayerOneDb();
      seeded
        .prepare(
          `INSERT INTO session_input_queue
             (delivery_id, session_key, idempotency_key, input_kind, payload_json, attempts, available_at, created_at, updated_at)
           VALUES ('d-keep', 'agent:daedalus:subagent:test', 'k-keep', 'user', '{"version":1,"input":{"kind":"user","text":"hi"}}', 0, 1, 1, 1)`,
        )
        .run();
      seeded.exec("DROP TABLE session_input_sender_watermarks");
      seeded
        .prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'")
        .run(String(PLAYER_ONE_DB_SCHEMA_VERSION - 1));
      closePlayerOneDb();

      const upgraded = getPlayerOneDb();
      expect(readStoredPlayerOneDbSchemaVersion(upgraded)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      const table = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_input_sender_watermarks'")
        .get() as { name: string } | undefined;
      expect(table?.name).toBe("session_input_sender_watermarks");
      expect(upgraded.prepare("SELECT delivery_id FROM session_input_queue").all()).toEqual([
        { delivery_id: "d-keep" },
      ]);

      const copies = listPreMigrationCopies(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME), PLAYER_ONE_DB_FILENAME);
      expect(copies).toHaveLength(1);
      expect(path.basename(copies[0])).toMatch(new RegExp(`^1p\\.db\\.pre-v${PLAYER_ONE_DB_SCHEMA_VERSION}-`));
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      env.restore();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
