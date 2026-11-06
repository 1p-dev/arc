/**
 * Schema 58: the share kinds' tables (private-repo/1p/plans/shared-documents/ D13).
 *
 * The three retired tables are the migration runner's, the first drop and the
 * one after a rollback (`migrations/2026-10-26-share-kinds-fold.test.ts`);
 * these cases boot an older image's leftovers into `migratePlayerOneDb` and
 * pin that it leaves them alone, so `player-one-db` needs nothing from `a2a`.
 * The 57 shape of the retired tables is frozen in the fixture.
 */

import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_KINDS_FOLD_MIGRATION_ID } from "../a2a/open/fold-drop.js";
import {
  grantState,
  migratedFoldDb,
  recreateFoldedTables,
  seedAgentShare,
  seedContext,
  seedGrant,
  seedOldOpenRow,
  seedShareRow,
  tableNames,
} from "../a2a/open/fold-drop.test-helpers.js";
import { playerOneMigrationMarkerKey } from "../migrations/marker-key.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";
import { SHARE_KIND_TABLE_NAMES } from "./share-kinds-schema.js";

const open: DatabaseSync[] = [];

function migrated(): DatabaseSync {
  const db = migratedFoldDb();
  open.push(db);
  return db;
}

/** The fold has run here: its marker stands, as the runner writes it. */
function folded(): DatabaseSync {
  const db = migrated();
  db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run(
    playerOneMigrationMarkerKey(SHARE_KINDS_FOLD_MIGRATION_ID),
    "2026-10-26T00:00:00.000Z",
  );
  return db;
}

afterEach(() => {
  for (const db of open.splice(0)) {
    db.close();
  }
});

describe("schema 58 after a rollback", () => {
  it("leaves the reappeared old tables and their rows to the migration runner, marker or not", () => {
    for (const db of [migrated(), folded()]) {
      recreateFoldedTables(db);
      seedGrant(db, "g-open");
      seedOldOpenRow(db, "pub-shop", "g-open");

      migratePlayerOneDb(db);

      expect(tableNames(db)).toContain("a2a_open_publications");
      expect(grantState(db, "g-open")).toBe("active");
    }
  });

  it("keeps unrelated rows byte for byte and stamps the exported version", () => {
    const db = folded();
    seedGrant(db, "g-paired", { grantee: "peer-1" });
    seedContext(db, "g-paired:ctx", "g-paired");
    db.prepare(
      `INSERT INTO a2a_published_agents (publication_id, host_peer_id, host_agent_id, created_at, updated_at)
       VALUES ('pub-1', 'peer-self', 'shopbot', 1, 2)`,
    ).run();
    const before = ["a2a_grants", "a2a_contexts", "a2a_published_agents"].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all(),
    );
    recreateFoldedTables(db);

    migratePlayerOneDb(db);

    expect(
      ["a2a_grants", "a2a_contexts", "a2a_published_agents"].map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
    ).toEqual(before);
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
  });
});

describe("the share kinds' tables", () => {
  it("are created on a fresh database and a second boot changes nothing", () => {
    const db = migrated();
    for (const table of SHARE_KIND_TABLE_NAMES) {
      expect(tableNames(db)).toContain(table);
    }
    const schema = db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    migratePlayerOneDb(db);
    expect(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
  });

  it("go with their share: deleting the share row takes the link, its conversations and a room", () => {
    const db = migrated();
    seedAgentShare(db, "share-1", "pub-shop", null);
    db.prepare(
      `INSERT INTO share_agent_conversations (context_key, publication_id, turns_used, created_at, updated_at)
       VALUES ('g:v', 'pub-shop', 2, 1, 1)`,
    ).run();
    seedShareRow(db, "room-1", "chat");
    db.prepare("INSERT INTO share_rooms (share_local_id, publication_id, uses) VALUES ('room-1', 'pub-room', 0)").run();

    db.exec("DELETE FROM shares");

    for (const table of SHARE_KIND_TABLE_NAMES) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
  });

  it("cannot name a share this instance does not hold, nor a link that does not exist", () => {
    const db = migrated();
    expect(() => seedAgentShareLinkOnly(db, "no-such-share", "pub-x")).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO share_agent_conversations (context_key, publication_id, created_at, updated_at)
           VALUES ('g:v', 'no-such-link', 1, 1)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db.prepare("INSERT INTO share_rooms (share_local_id, publication_id) VALUES ('no-such-share', 'pub')").run(),
    ).toThrow();
  });

  it("refuse a bad link state, a negative counter, a second link on one publication and a zero use limit", () => {
    const db = migrated();
    seedAgentShare(db, "share-1", "pub-shop", null);
    expect(() =>
      db.prepare("UPDATE share_agent_links SET link_state = 'closed' WHERE share_local_id = 'share-1'").run(),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE share_agent_links SET counter_turns_used = -1 WHERE share_local_id = 'share-1'").run(),
    ).toThrow();
    seedShareRow(db, "share-2", "agent");
    expect(() => seedAgentShareLinkOnly(db, "share-2", "pub-shop")).toThrow();
    seedShareRow(db, "room-1", "chat");
    expect(() =>
      db
        .prepare("INSERT INTO share_rooms (share_local_id, publication_id, max_uses) VALUES ('room-1', 'pub', 0)")
        .run(),
    ).toThrow();
  });
});

function seedAgentShareLinkOnly(db: DatabaseSync, shareLocalId: string, publicationId: string): void {
  db.prepare(
    `INSERT INTO share_agent_links
       (share_local_id, publication_id, link_state, cap_turns_per_minute_conversation,
        cap_new_conversations_per_hour_address, cap_concurrent_conversations, cap_new_conversations_per_minute,
        cap_turns_per_minute, cap_concurrent_streams, cap_concurrent_streams_per_address, cap_round_trip_ceiling,
        cap_stream_deadline_ms, created_at, updated_at)
     VALUES (?, ?, 'pending', 6, 10, 50, 20, 60, 50, 2, 12, 120000, 1, 1)`,
  ).run(shareLocalId, publicationId);
}
