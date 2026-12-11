/**
 * The arc_divisions table arriving on a fresh database and on one upgraded
 * from the previous 1p.db schema version (T-1210).
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb, readStoredPlayerOneDbSchemaVersion } from "./schema.js";

describe("arc_divisions schema migration", () => {
  it("creates the table idempotently on a fresh database, keyed by root_key and division_id", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      migratePlayerOneDb(db);
      const columns = db.prepare("PRAGMA table_info(arc_divisions)").all() as Array<{
        name: string;
        pk: number;
      }>;
      expect(columns.map((column) => column.name).toSorted()).toEqual([
        "display_name",
        "division_id",
        "root_key",
        "updated_at",
        "updated_by",
      ]);
      expect(
        columns
          .filter((column) => column.pk > 0)
          .map((column) => column.name)
          .toSorted(),
      ).toEqual(["division_id", "root_key"]);
      expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it("adds the table to a database one version behind and keeps its other tables", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      db.exec("DROP TABLE arc_divisions");
      db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
        String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
      );
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'arc_divisions'").get()).toEqual({
        name: "arc_divisions",
      });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'skill_note_writers'").get()).toEqual({
        name: "skill_note_writers",
      });
    } finally {
      db.close();
    }
  });
});
