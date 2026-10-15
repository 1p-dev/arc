/**
 * A late send's marks arriving on a database that already holds conversations:
 * schema version 56, chained after the transfer ref (55).
 *
 * Four nullable columns on `a2a_contexts` and two partial indexes, and nothing
 * else: no table and no row. What can go wrong is what a fresh database cannot
 * show, so the starting point is the previous version WITH A ROW IN IT, built by
 * running the real migration and taking away only what this version adds.
 *
 * Pinned: the existing row survives byte for byte with every new column empty,
 * the columns and both indexes are there with the shape the store reads, the
 * schema version moved, and a second boot changes nothing.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

const NEW_COLUMNS = ["carried_up_to", "received_reply_ids", "pull_owed_at", "late_mark_at"] as const;
const NEW_INDEXES = ["idx_a2a_contexts_late_mark", "idx_a2a_contexts_pull_owed"] as const;

function seedPreviousVersion(db: DatabaseSync): void {
  migratePlayerOneDb(db);
  for (const index of NEW_INDEXES) {
    db.exec(`DROP INDEX IF EXISTS ${index}`);
  }
  for (const column of NEW_COLUMNS) {
    db.exec(`ALTER TABLE a2a_contexts DROP COLUMN ${column}`);
  }
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(PLAYER_ONE_DB_SCHEMA_VERSION - 1),
  );
  db.prepare(
    `INSERT INTO a2a_contexts
       (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
        return_route_json, state, created_at, updated_at, reply_poke_url)
     VALUES ('g1:ctx', 'g1', 'server', 'ctx', 'agent:general:a2a:one', 'general', '{}', 'active', 1, 2,
             'https://importer.example/webhooks/abc')`,
  ).run();
}

type Row = Record<string, unknown>;

function columnsOf(db: DatabaseSync): Map<string, { type: string; notnull: number; dflt_value: unknown }> {
  const rows = db.prepare("PRAGMA table_info(a2a_contexts)").all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
  }>;
  return new Map(rows.map((row) => [row.name, row]));
}

describe("adding a late send's marks to a conversation table that was already running", () => {
  it("keeps the existing row and adds four empty columns and two partial indexes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedPreviousVersion(db);
      // The control: none of it is there before, so this measures a change.
      for (const column of NEW_COLUMNS) {
        expect(columnsOf(db).has(column), column).toBe(false);
      }
      const before = db.prepare("SELECT * FROM a2a_contexts WHERE context_key = 'g1:ctx'").get() as Row;

      migratePlayerOneDb(db);

      const after = db.prepare("SELECT * FROM a2a_contexts WHERE context_key = 'g1:ctx'").get() as Row;
      expect(after).toEqual({
        ...before,
        carried_up_to: null,
        received_reply_ids: null,
        pull_owed_at: null,
        late_mark_at: null,
      });
      const columns = columnsOf(db);
      expect(columns.get("carried_up_to")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
      expect(columns.get("received_reply_ids")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
      expect(columns.get("pull_owed_at")).toMatchObject({ type: "INTEGER", notnull: 0, dflt_value: null });
      expect(columns.get("late_mark_at")).toMatchObject({ type: "INTEGER", notnull: 0, dflt_value: null });

      // PARTIAL, so they hold only the rows that carry a mark and a quiet
      // instance's sweep reads an empty index.
      const indexes = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'a2a_contexts'")
        .all() as Array<{ name: string; sql: string | null }>;
      expect(indexes.find((index) => index.name === "idx_a2a_contexts_late_mark")?.sql).toContain(
        "WHERE late_mark_at IS NOT NULL",
      );
      expect(indexes.find((index) => index.name === "idx_a2a_contexts_pull_owed")?.sql).toContain(
        "WHERE pull_owed_at IS NOT NULL",
      );

      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
    } finally {
      db.close();
    }
  });

  it("changes nothing on a second boot", () => {
    const db = new DatabaseSync(":memory:");
    try {
      seedPreviousVersion(db);
      migratePlayerOneDb(db);
      const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
      const rows = db.prepare("SELECT * FROM a2a_contexts").all();

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
      expect(db.prepare("SELECT * FROM a2a_contexts").all()).toEqual(rows);
    } finally {
      db.close();
    }
  });

  it("gives a fresh database the same columns the upgrade adds", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      const columns = columnsOf(db);
      for (const column of NEW_COLUMNS) {
        expect(columns.get(column)?.notnull, column).toBe(0);
      }
    } finally {
      db.close();
    }
  });
});
