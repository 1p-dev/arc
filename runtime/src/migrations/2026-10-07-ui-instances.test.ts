/**
 * The `ui_instances` migration over a real `:memory:` 1p.db, through the real
 * schema migrator for everything that is not this table.
 *
 * Pinned: `verify` is false on a database without the table and true after
 * `run`; a second run changes nothing; a row written between the two runs
 * survives byte for byte; and a table missing one column fails `verify`, so
 * a column added to the DDL without being added to the column list is caught
 * at boot rather than at the first read that needs it.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { UI_INSTANCES_COLUMNS, UI_INSTANCES_TABLE } from "../ui-cards/store.js";
import { migration } from "./2026-10-07-ui-instances.js";

const log = { info: () => {}, warn: () => {} };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  return db;
}

function columnsOf(db: DatabaseSync): string[] {
  return (db.prepare(`PRAGMA table_info(${UI_INSTANCES_TABLE})`).all() as Array<{ name: string }>).map((r) => r.name);
}

describe("2026-10-07-ui-instances", () => {
  it("is named and kinded as the convention requires", () => {
    expect(migration.id).toBe("2026-10-07-ui-instances");
    expect(migration.kind).toBe("schema");
  });

  it("creates the table with every column the store reads, and verifies from the schema", () => {
    const db = freshDb();
    // The control: a fresh 1p.db has no such table, so verify measures a change.
    expect(columnsOf(db)).toEqual([]);
    expect(migration.verify({ db, log })).toBe(false);

    migration.run({ db, log });

    expect(columnsOf(db)).toEqual([...UI_INSTANCES_COLUMNS]);
    expect(migration.verify({ db, log })).toBe(true);
    const indexes = (db.prepare(`PRAGMA index_list(${UI_INSTANCES_TABLE})`).all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_ui_instances_session",
        "idx_ui_instances_pending",
        "idx_ui_instances_press_key",
        "idx_ui_instances_in_flight",
      ]),
    );
  });

  it("runs twice without touching a row written in between", () => {
    const db = freshDb();
    migration.run({ db, log });
    db.prepare(
      `INSERT INTO ${UI_INSTANCES_TABLE}
         (ui_id, version, catalogue, session_key, title, spec_json, data_json, final_actions_json, state, created_at, updated_at)
       VALUES ('ui_aaaaaaaaaaaaaaaaaaaa', 'v0.9.1', 'player-one-chat@1', 'agent:main:main', 'Pick one', '{"components":[]}', '{}', '["choose"]', 'open', 't1', 't1')`,
    ).run();
    const before = db.prepare(`SELECT * FROM ${UI_INSTANCES_TABLE}`).all();

    migration.run({ db, log });

    expect(db.prepare(`SELECT * FROM ${UI_INSTANCES_TABLE}`).all()).toEqual(before);
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("reports a table that lacks a column as not converted", () => {
    const db = freshDb();
    migration.run({ db, log });
    db.exec(`ALTER TABLE ${UI_INSTANCES_TABLE} DROP COLUMN notes`);

    expect(migration.verify({ db, log })).toBe(false);
  });
});
