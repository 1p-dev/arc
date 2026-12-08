/**
 * The skill_note_writers table arriving on a fresh database and on one upgraded
 * from the previous 1p.db schema version (T-1207).
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

describe("skill_note_writers schema migration", () => {
  it("creates the table idempotently on a fresh database, keyed by skill and session", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      migratePlayerOneDb(db);
      const columns = db.prepare("PRAGMA table_info(skill_note_writers)").all() as Array<{
        name: string;
        pk: number;
      }>;
      expect(columns.map((column) => column.name).toSorted()).toEqual([
        "session_key",
        "sha256",
        "skill",
        "written_at",
      ]);
      expect(columns.filter((column) => column.pk > 0).map((column) => column.name).toSorted()).toEqual([
        "session_key",
        "skill",
      ]);
      expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it("adds the table to a database one version behind and keeps its other tables", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE skill_note_writers");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'skill_note_writers'").get()).toEqual({
        name: "skill_note_writers",
      });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_input_queue'").get()).toEqual({
        name: "session_input_queue",
      });
    } finally {
      db.close();
    }
  });
});
