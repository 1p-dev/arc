import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LAST_REPLY_FILL_CURSOR_META_KEY, LAST_REPLY_FILL_DONE_META_KEY } from "../sidebar/last-reply-fill.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "../sidebar/operator-participation-backfill.js";
import {
  PLAYER_ONE_DB_SCHEMA_VERSION,
  SESSION_LIST_ROW_SCHEMA_VERSION,
  migratePlayerOneDb,
  readStoredPlayerOneDbSchemaVersion,
} from "./schema.js";

/**
 * What the chat list shows on a row, arriving on a database that was already
 * running: built by the real migration, then without what this version adds.
 */
const ADDED_COLUMNS = ["lastReply", "lastReplyAt", "avatarKind", "avatarValue"];

function olderDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migratePlayerOneDb(db);
  db.exec("DROP TRIGGER trg_session_index_last_reply_conversation");
  db.exec("DROP INDEX idx_session_index_avatar_image");
  for (const column of ADDED_COLUMNS) {
    db.exec(`ALTER TABLE session_index DROP COLUMN ${column}`);
  }
  db.prepare("UPDATE player_one_meta SET value = ? WHERE key = 'schema_version'").run(
    String(SESSION_LIST_ROW_SCHEMA_VERSION - 1),
  );
  return db;
}

const columnsOf = (db: DatabaseSync) =>
  (db.prepare("PRAGMA table_info(session_index)").all() as Array<{ name: string }>).map((column) => column.name);

const metaValue = (db: DatabaseSync, key: string): string | undefined =>
  (db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as { value?: string } | undefined)?.value;

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

describe("the chat list's columns on session_index", () => {
  it("arrive on an older database with its chats kept, and a second start changes nothing", () => {
    const db = olderDb();
    try {
      const at = "2026-11-01T12:00:00.000Z";
      db.prepare(
        "INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt) VALUES (?, 's1', 'main', ?, ?)",
      ).run("agent:main:aa:old", at, at);
      expect(columnsOf(db)).not.toEqual(expect.arrayContaining(ADDED_COLUMNS));

      migratePlayerOneDb(db);
      expect(columnsOf(db)).toEqual(expect.arrayContaining(ADDED_COLUMNS));
      expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      const read = db.prepare("SELECT sessionId, updatedAt, lastReply, lastReplyAt FROM session_index");
      expect(read.all()).toEqual([{ sessionId: "s1", updatedAt: at, lastReply: null, lastReplyAt: null }]);

      db.prepare("UPDATE session_index SET lastReply = 'Done.', lastReplyAt = ?").run(at);
      migratePlayerOneDb(db);
      expect(read.all()).toEqual([{ sessionId: "s1", updatedAt: at, lastReply: "Done.", lastReplyAt: at }]);
    } finally {
      db.close();
    }
  });

  it("does not update existing rows or drop unrelated metadata on a first update when the columns are absent", () => {
    const db = olderDb();
    try {
      const at = "2026-11-01T12:00:00.000Z";
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, title, lastText, lastTextAt, isPinned, pinLabel, unread, unreadAgentCount, createdAt, updatedAt)
         VALUES (?, 's1', 'main', 'First chat', 'Hello', ?, 1, 'Pinned', 1, 3, ?, ?)`,
      ).run("agent:main:aa:first", at, at, at);
      setMeta(db, OPERATOR_BACKFILL_DONE_META_KEY, at);
      setMeta(db, "keep_unrelated_meta", "still-here");

      db.exec(`
        CREATE TEMP TABLE session_index_updates (sessionKey TEXT);
        CREATE TEMP TRIGGER trg_watch_session_index_updates
        AFTER UPDATE ON session_index
        BEGIN
          INSERT INTO session_index_updates (sessionKey) VALUES (NEW.sessionKey);
        END;
      `);

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT sessionKey FROM session_index_updates").all()).toEqual([]);
      expect(
        db
          .prepare(
            `SELECT title, lastText, lastTextAt, isPinned, pinLabel, unread, unreadAgentCount,
                    lastReply, lastReplyAt, avatarKind, avatarValue, updatedAt
               FROM session_index WHERE sessionKey = ?`,
          )
          .get("agent:main:aa:first"),
      ).toEqual({
        title: "First chat",
        lastText: "Hello",
        lastTextAt: at,
        isPinned: 1,
        pinLabel: "Pinned",
        unread: 1,
        unreadAgentCount: 3,
        lastReply: null,
        lastReplyAt: null,
        avatarKind: null,
        avatarValue: null,
        updatedAt: at,
      });
      expect(metaValue(db, OPERATOR_BACKFILL_DONE_META_KEY)).toBe(at);
      expect(metaValue(db, "keep_unrelated_meta")).toBe("still-here");
    } finally {
      db.close();
    }
  });

  it.each([
    ["the version before", SESSION_LIST_ROW_SCHEMA_VERSION - 1],
    ["an even older version", SESSION_LIST_ROW_SCHEMA_VERSION - 4],
  ])(
    "clears lastReply, lastReplyAt, and both fill markers after a step back to %s, leaving every other column untouched",
    (_label, stepBackVersion) => {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec("PRAGMA foreign_keys = ON;");
        migratePlayerOneDb(db);
        const at = "2026-11-01T12:00:00.000Z";
        const imageHash = "a".repeat(48);
        db.prepare(
          `INSERT INTO session_index
             (sessionKey, sessionId, agentId, title, lastText, lastTextAt, isPinned, pinLabel, unread, unreadAgentCount,
              lastReply, lastReplyAt, avatarKind, avatarValue, createdAt, updatedAt)
           VALUES (?, 's1', 'main', 'Active chat', 'Newer text', ?, 1, 'Work', 1, 2, 'Old reply', ?, 'icon', 'lucide:zap', ?, ?)`,
        ).run("agent:main:aa:active", at, at, at, at);
        db.prepare(
          `INSERT INTO session_index
             (sessionKey, sessionId, agentId, title, lastText, lastTextAt, lastReply, lastReplyAt,
              avatarKind, avatarValue, createdAt, updatedAt, deletedAt)
           VALUES (?, 's2', 'main', 'Trashed chat', 'Old text', ?, 'Deleted chat reply', ?, 'image', ?, ?, ?, ?)`,
        ).run("agent:main:aa:trashed", at, at, imageHash, at, at, at);
        setMeta(db, LAST_REPLY_FILL_DONE_META_KEY, at);
        setMeta(
          db,
          LAST_REPLY_FILL_CURSOR_META_KEY,
          JSON.stringify({ startedAt: at, lastAt: at, sessionKey: "agent:main:aa:active" }),
        );
        setMeta(db, OPERATOR_BACKFILL_DONE_META_KEY, at);
        setMeta(db, "keep_unrelated_meta", "still-here");

        // What the older version does when it opens the database: leaves the additive columns and writes its own version.
        setMeta(db, "schema_version", String(stepBackVersion));

        const beforeActive = db
          .prepare("SELECT * FROM session_index WHERE sessionKey = ?")
          .get("agent:main:aa:active") as Record<string, unknown>;
        const beforeTrashed = db
          .prepare("SELECT * FROM session_index WHERE sessionKey = ?")
          .get("agent:main:aa:trashed") as Record<string, unknown>;

        migratePlayerOneDb(db);

        expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
        expect(db.prepare("SELECT * FROM session_index WHERE sessionKey = ?").get("agent:main:aa:active")).toEqual({
          ...beforeActive,
          lastReply: null,
          lastReplyAt: null,
        });
        expect(db.prepare("SELECT * FROM session_index WHERE sessionKey = ?").get("agent:main:aa:trashed")).toEqual({
          ...beforeTrashed,
          lastReply: null,
          lastReplyAt: null,
        });
        expect(metaValue(db, LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();
        expect(metaValue(db, LAST_REPLY_FILL_CURSOR_META_KEY)).toBeUndefined();
        expect(metaValue(db, OPERATOR_BACKFILL_DONE_META_KEY)).toBe(at);
        expect(metaValue(db, "keep_unrelated_meta")).toBe("still-here");
      } finally {
        db.close();
      }
    },
  );

  it("leaves last replies and fill markers untouched on a normal restart at the current schema", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migratePlayerOneDb(db);
      const at = "2026-11-01T12:00:00.000Z";
      const cursor = JSON.stringify({ startedAt: at, lastAt: at, sessionKey: "agent:main:aa:steady" });
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastReply, lastReplyAt, avatarKind, avatarValue, createdAt, updatedAt)
         VALUES (?, 's1', 'main', 'Steady reply', ?, 'icon', 'lucide:flask', ?, ?)`,
      ).run("agent:main:aa:steady", at, at, at);
      setMeta(db, LAST_REPLY_FILL_DONE_META_KEY, at);
      setMeta(db, LAST_REPLY_FILL_CURSOR_META_KEY, cursor);

      db.exec(`
        CREATE TEMP TABLE session_index_updates (sessionKey TEXT);
        CREATE TEMP TRIGGER trg_watch_restart_updates
        AFTER UPDATE ON session_index
        BEGIN
          INSERT INTO session_index_updates (sessionKey) VALUES (NEW.sessionKey);
        END;
      `);

      migratePlayerOneDb(db);

      expect(db.prepare("SELECT sessionKey FROM session_index_updates").all()).toEqual([]);
      expect(
        db
          .prepare("SELECT lastReply, lastReplyAt, avatarKind, avatarValue FROM session_index WHERE sessionKey = ?")
          .get("agent:main:aa:steady"),
      ).toEqual({
        lastReply: "Steady reply",
        lastReplyAt: at,
        avatarKind: "icon",
        avatarValue: "lucide:flask",
      });
      expect(metaValue(db, LAST_REPLY_FILL_DONE_META_KEY)).toBe(at);
      expect(metaValue(db, LAST_REPLY_FILL_CURSOR_META_KEY)).toBe(cursor);
    } finally {
      db.close();
    }
  });

  it("rolls back atomically if the start breaks off before stamping schema_version, and repairs cleanly on retry", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      migratePlayerOneDb(db);
      const at = "2026-11-01T12:00:00.000Z";
      const cursor = JSON.stringify({ startedAt: at, lastAt: at, sessionKey: "agent:main:aa:interrupted" });
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastReply, lastReplyAt, createdAt, updatedAt)
         VALUES (?, 's1', 'main', 'Stale reply', ?, ?, ?)`,
      ).run("agent:main:aa:interrupted", at, at, at);
      setMeta(db, LAST_REPLY_FILL_DONE_META_KEY, at);
      setMeta(db, LAST_REPLY_FILL_CURSOR_META_KEY, cursor);
      setMeta(db, "schema_version", String(SESSION_LIST_ROW_SCHEMA_VERSION - 1));

      db.exec(`
        CREATE TEMP TRIGGER trg_fail_schema_version_write
        BEFORE UPDATE ON player_one_meta
        WHEN NEW.key = 'schema_version'
        BEGIN
          SELECT RAISE(ABORT, 'simulated interruption');
        END;
      `);

      expect(() => migratePlayerOneDb(db)).toThrow(/simulated interruption/);
      expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(SESSION_LIST_ROW_SCHEMA_VERSION - 1);
      expect(
        db
          .prepare("SELECT lastReply, lastReplyAt FROM session_index WHERE sessionKey = ?")
          .get("agent:main:aa:interrupted"),
      ).toEqual({ lastReply: "Stale reply", lastReplyAt: at });
      expect(metaValue(db, LAST_REPLY_FILL_DONE_META_KEY)).toBe(at);
      expect(metaValue(db, LAST_REPLY_FILL_CURSOR_META_KEY)).toBe(cursor);

      db.exec("DROP TRIGGER trg_fail_schema_version_write");
      migratePlayerOneDb(db);

      expect(readStoredPlayerOneDbSchemaVersion(db)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
      expect(
        db
          .prepare("SELECT lastReply, lastReplyAt FROM session_index WHERE sessionKey = ?")
          .get("agent:main:aa:interrupted"),
      ).toEqual({ lastReply: null, lastReplyAt: null });
      expect(metaValue(db, LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();
      expect(metaValue(db, LAST_REPLY_FILL_CURSOR_META_KEY)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
