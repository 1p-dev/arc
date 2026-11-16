import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "./database.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb, renameLegacyPlayerOneDbNames } from "./schema.js";

/**
 * The names an older build gave things inside the database are renamed once,
 * the first time this build opens the file (operator ruling 45, RULES.md DB1
 * to DB3), and never again. A fixture written the way the old build left it is
 * opened twice: the first open renames, the second finds nothing to do, and no
 * row is lost, duplicated or rewritten in between.
 */

const MARKER_ID = "2026-09-23-operator-card-from-branding";
const tempDirs: string[] = [];

function tempDbFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-db-legacy-names-"));
  tempDirs.push(dir);
  return path.join(dir, "1p.db");
}

function openRaw(file: string): DatabaseSync {
  return new (requireNodeSqlite().DatabaseSync)(file);
}

/** A database in the shape the old build left it: `easy_meta`, `easy_migration:` markers, `easySessionVersion`. */
function writeOldBuildDb(file: string): void {
  const db = openRaw(file);
  migratePlayerOneDb(db);
  db.exec("ALTER TABLE player_one_meta RENAME TO easy_meta");
  db.exec("ALTER TABLE chat_history_index RENAME COLUMN playerOneSessionVersion TO easySessionVersion");
  const insert = db.prepare("INSERT INTO easy_meta (key, value) VALUES (?, ?)");
  insert.run(`easy_migration:${MARKER_ID}`, '{"at":"2026-09-23"}');
  insert.run("easy_migration:2026-09-24-branding-operator-fields-cleanup", '{"at":"2026-09-24"}');
  insert.run("engram_settings_import_v1", "done");
  // Not a marker: `_` is a LIKE wildcard, and a match by pattern would take it.
  insert.run("easyXmigration:not-a-marker", "kept");
  db.prepare(
    `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, easySessionVersion, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("session-1", "/state/agents/main/sessions/session-1.jsonl", 1, 10, 1, 1, "2026-10-01T00:00:00.000Z");
  db.close();
}

function metaRows(db: DatabaseSync): Array<{ key: string; value: string }> {
  return db.prepare("SELECT key, value FROM player_one_meta ORDER BY key").all() as Array<{
    key: string;
    value: string;
  }>;
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

function tables(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((t) => t.name);
}

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("an old build's 1p.db, opened by this build", () => {
  it("is renamed on the first open and left alone on the second", () => {
    const file = tempDbFile();
    writeOldBuildDb(file);
    const raw = openRaw(file);
    const legacyRowCount = (raw.prepare("SELECT COUNT(*) AS n FROM easy_meta").get() as { n: number }).n;
    raw.close();

    setPlayerOneDbPathForTests(file);
    const first = getPlayerOneDb();
    expect(tables(first)).toContain("player_one_meta");
    expect(tables(first)).not.toContain("easy_meta");
    const afterFirst = metaRows(first);
    expect(afterFirst).toHaveLength(legacyRowCount);
    expect(afterFirst).toEqual(
      expect.arrayContaining([
        { key: "easyXmigration:not-a-marker", value: "kept" },
        { key: "engram_settings_import_v1", value: "done" },
        { key: `player_one_migration:${MARKER_ID}`, value: '{"at":"2026-09-23"}' },
        { key: "player_one_migration:2026-09-24-branding-operator-fields-cleanup", value: '{"at":"2026-09-24"}' },
        { key: "schema_version", value: String(PLAYER_ONE_DB_SCHEMA_VERSION) },
      ]),
    );
    expect(afterFirst.filter((row) => row.key.startsWith("easy_migration:"))).toEqual([]);
    expect(columns(first, "chat_history_index")).toContain("playerOneSessionVersion");
    expect(columns(first, "chat_history_index")).not.toContain("easySessionVersion");
    expect(first.prepare("SELECT playerOneSessionVersion AS v FROM chat_history_index").get()).toEqual({ v: 1 });
    closePlayerOneDb();

    const second = getPlayerOneDb();
    expect(metaRows(second)).toEqual(afterFirst);
    expect(renameLegacyPlayerOneDbNames(second)).toEqual({
      metaTable: "none",
      markersRenamed: 0,
      sessionVersionColumn: "none",
    });
    expect(second.prepare("SELECT COUNT(*) AS n FROM chat_history_index").get()).toEqual({ n: 1 });
  });

  it("keeps the schema version the old build reached, so no boot-once step reruns", () => {
    const file = tempDbFile();
    writeOldBuildDb(file);
    const db = openRaw(file);
    db.prepare("UPDATE easy_meta SET value = '41' WHERE key = 'schema_version'").run();

    const report = renameLegacyPlayerOneDbNames(db);

    expect(report).toEqual({ metaTable: "renamed", markersRenamed: 2, sessionVersionColumn: "renamed" });
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: "41",
    });
    db.close();
  });

  it("is a no-op on a database already in the new shape", () => {
    const db = openRaw(":memory:");
    migratePlayerOneDb(db);
    const before = metaRows(db);

    expect(renameLegacyPlayerOneDbNames(db)).toEqual({
      metaTable: "none",
      markersRenamed: 0,
      sessionVersionColumn: "none",
    });
    migratePlayerOneDb(db);
    expect(metaRows(db)).toEqual(before);
    db.close();
  });
});

describe("the conflict cases (RULES.md DB1 to DB3)", () => {
  it("drops an empty player_one_meta that a newer build created, then renames", () => {
    const file = tempDbFile();
    writeOldBuildDb(file);
    const db = openRaw(file);
    db.exec("CREATE TABLE player_one_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

    expect(renameLegacyPlayerOneDbNames(db).metaTable).toBe("replaced-empty");
    expect(tables(db)).not.toContain("easy_meta");
    expect(metaRows(db).map((row) => row.key)).toContain(`player_one_migration:${MARKER_ID}`);
    db.close();
  });

  it("touches neither table when both hold rows, and says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = tempDbFile();
    writeOldBuildDb(file);
    const db = openRaw(file);
    db.exec("CREATE TABLE player_one_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO player_one_meta (key, value) VALUES ('schema_version', '55')").run();
    const legacyBefore = db.prepare("SELECT key, value FROM easy_meta ORDER BY key").all();

    expect(renameLegacyPlayerOneDbNames(db).metaTable).toBe("conflict");
    expect(renameLegacyPlayerOneDbNames(db).metaTable).toBe("conflict");

    expect(db.prepare("SELECT key, value FROM easy_meta ORDER BY key").all()).toEqual(legacyBefore);
    expect(metaRows(db)).toEqual([{ key: "schema_version", value: "55" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("both easy_meta and player_one_meta hold rows"));
    db.close();
  });

  it("leaves an old marker where the new key already exists, and keeps the new value", () => {
    const db = openRaw(":memory:");
    migratePlayerOneDb(db);
    const insert = db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)");
    insert.run(`easy_migration:${MARKER_ID}`, "old");
    insert.run(`player_one_migration:${MARKER_ID}`, "new");
    insert.run("easy_migration:only-old", "old-only");

    expect(renameLegacyPlayerOneDbNames(db).markersRenamed).toBe(1);
    expect(renameLegacyPlayerOneDbNames(db).markersRenamed).toBe(0);

    const rows = Object.fromEntries(metaRows(db).map((row) => [row.key, row.value]));
    expect(rows[`player_one_migration:${MARKER_ID}`]).toBe("new");
    expect(rows[`easy_migration:${MARKER_ID}`]).toBe("old");
    expect(rows["player_one_migration:only-old"]).toBe("old-only");
    expect(rows["easy_migration:only-old"]).toBeUndefined();
    db.close();
  });

  it("copies session versions across when both columns exist, once", () => {
    const db = openRaw(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE chat_history_index ADD COLUMN easySessionVersion INTEGER");
    const insert = db.prepare(
      `INSERT INTO chat_history_index
         (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, easySessionVersion, playerOneSessionVersion, updatedAt)
       VALUES (?, ?, 1, 1, 1, ?, ?, '2026-10-01T00:00:00.000Z')`,
    );
    insert.run("only-old", "/a.jsonl", 1, null);
    insert.run("both", "/b.jsonl", 1, 2);

    expect(renameLegacyPlayerOneDbNames(db).sessionVersionColumn).toBe("copied");
    expect(renameLegacyPlayerOneDbNames(db).sessionVersionColumn).toBe("none");

    expect(
      db
        .prepare(
          "SELECT sessionId, easySessionVersion, playerOneSessionVersion FROM chat_history_index ORDER BY sessionId",
        )
        .all(),
    ).toEqual([
      { sessionId: "both", easySessionVersion: null, playerOneSessionVersion: 2 },
      { sessionId: "only-old", easySessionVersion: null, playerOneSessionVersion: 1 },
    ]);
    db.close();
  });
});
