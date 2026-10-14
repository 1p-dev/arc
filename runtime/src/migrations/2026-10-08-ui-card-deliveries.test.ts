/**
 * The `ui_card_deliveries` migration over a real `:memory:` 1p.db, through
 * the real schema migrator for everything that is not this table: `verify` is
 * false without the table and true after `run`, a second run changes nothing,
 * and a table missing a column fails `verify`.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { UI_CARD_DELIVERIES_COLUMNS, UI_CARD_DELIVERIES_TABLE } from "../ui-cards/channels/deliveries.js";
import { migration } from "./2026-10-08-ui-card-deliveries.js";
import { PLAYER_ONE_MIGRATIONS } from "./registry.js";

const log = { info: () => {}, warn: () => {} };

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  return db;
}

function columnsOf(db: DatabaseSync): string[] {
  return (db.prepare(`PRAGMA table_info(${UI_CARD_DELIVERIES_TABLE})`).all() as Array<{ name: string }>).map(
    (r) => r.name,
  );
}

describe("2026-10-08-ui-card-deliveries", () => {
  it("is named, kinded and registered as the convention requires", () => {
    expect(migration.id).toBe("2026-10-08-ui-card-deliveries");
    expect(migration.kind).toBe("schema");
    expect(PLAYER_ONE_MIGRATIONS).toContain(migration);
  });

  it("creates the table with every column the store reads, and verifies from the schema", () => {
    const db = freshDb();
    expect(columnsOf(db)).toEqual([]);
    expect(migration.verify({ db, log })).toBe(false);
    migration.run({ db, log });
    expect(columnsOf(db)).toEqual([...UI_CARD_DELIVERIES_COLUMNS]);
    expect(migration.verify({ db, log })).toBe(true);
  });

  it("runs twice without touching a row written in between", () => {
    const db = freshDb();
    migration.run({ db, log });
    db.prepare(
      `INSERT INTO ${UI_CARD_DELIVERIES_TABLE} (ui_id, channel, conversation_id, message_id, target, revision, created_at)
       VALUES ('ui_aaaaaaaaaaaaaaaaaaaa', 'telegram', '1', '7', 'telegram:1', 1, 't1')`,
    ).run();
    const before = db.prepare(`SELECT * FROM ${UI_CARD_DELIVERIES_TABLE}`).all();
    migration.run({ db, log });
    expect(db.prepare(`SELECT * FROM ${UI_CARD_DELIVERIES_TABLE}`).all()).toEqual(before);
  });

  it("fails verify on a table missing a column", () => {
    const db = freshDb();
    db.exec(`CREATE TABLE ${UI_CARD_DELIVERIES_TABLE} (ui_id TEXT, channel TEXT)`);
    expect(migration.verify({ db, log })).toBe(false);
  });
});
