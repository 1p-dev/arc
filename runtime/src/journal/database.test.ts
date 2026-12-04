import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { JOURNAL_DB_FILENAME } from "../player-one-db/journal-store-path.js";
import { getJournalDb, openJournalDb, runJournalDbWrite, setJournalDbPathForTests } from "./database.js";

/**
 * journal.db, the arc journal's own file: what an open leaves behind, on a new
 * file and on one that already holds entries.
 */

const JOURNAL_INDEXES = [
  "idx_journal_entries_arc",
  "idx_journal_entries_at",
  "idx_journal_entries_idem",
  "idx_journal_entries_project",
  "idx_journal_entries_root",
  "idx_journal_entries_root_status",
  "idx_journal_entries_runtime",
  "idx_journal_entries_session",
  "idx_journal_entries_status",
  "idx_journal_entries_task",
  "idx_journal_entries_wait",
  "idx_journal_entries_who",
  "idx_journal_files_name",
];

let directory = "";

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-db-"));
});

afterEach(() => {
  setJournalDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

function names(db: ReturnType<typeof openJournalDb>, type: "table" | "index"): string[] {
  const like = type === "index" ? "idx_journal_%" : "journal_%";
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name LIKE ? ORDER BY name").all(type, like) as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

const insertEntry = `INSERT INTO journal_entries (at, who, session_key, root_key, status, note)
  VALUES (1, 'w', 'agent:main:a', 'agent:main:a', ?, 'n')`;

describe("journal.db", () => {
  it("a new file gets its tables, its indexes, WAL, incremental auto-vacuum and its schema version", () => {
    const db = openJournalDb(path.join(directory, JOURNAL_DB_FILENAME));
    try {
      expect(names(db, "table")).toEqual([
        "journal_entries",
        "journal_files",
        "journal_stale_wait_flags",
        "journal_teams",
        "journal_wait_checks",
      ]);
      expect(names(db, "index")).toEqual(JOURNAL_INDEXES);
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      // 2 is INCREMENTAL: the prune can hand freed pages back without a VACUUM.
      expect(db.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
    } finally {
      db.close();
    }
  });

  it("opening a file that already holds entries keeps them", () => {
    const file = path.join(directory, JOURNAL_DB_FILENAME);
    const first = openJournalDb(file);
    first.prepare(insertEntry).run("active");
    first.close();
    const again = openJournalDb(file);
    try {
      expect(again.prepare("SELECT COUNT(*) AS n FROM journal_entries").get()).toEqual({ n: 1 });
    } finally {
      again.close();
    }
  });

  it("a version 2 file is upgraded in place: its entries read as status, task and routine, outside any arc", () => {
    const file = path.join(directory, JOURNAL_DB_FILENAME);
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE journal_entries (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
        manager_key TEXT, root_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'completed', 'failed')),
        task_id TEXT, note TEXT NOT NULL, idem_key TEXT, role TEXT, teams TEXT
      );
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note)
        VALUES (1, 'w', 'agent:main:a', 'agent:main:a', 'active', 'before');
      PRAGMA user_version = 2;
    `);
    old.close();
    const db = openJournalDb(file);
    try {
      expect(db.prepare("SELECT kind, scale, urgency, arc FROM journal_entries").all()).toEqual([
        { kind: "status", scale: "task", urgency: "routine", arc: null },
      ]);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
      // The new columns hold their values: the table refuses another.
      expect(() => db.exec("UPDATE journal_entries SET scale = 'epic'")).toThrow(/CHECK constraint failed/);
    } finally {
      db.close();
    }
  });

  it("a status outside the six is refused by the table itself", () => {
    const db = openJournalDb(":memory:");
    expect(() => db.prepare(insertEntry).run("done")).toThrow(/CHECK constraint failed/);
  });

  it("deleting an entry takes its file rows with it", () => {
    const db = openJournalDb(":memory:");
    const { lastInsertRowid } = db.prepare(insertEntry).run("active");
    db.prepare("INSERT INTO journal_files (entry_id, at, path, name) VALUES (?, 1, 'a/b.ts', 'b.ts')").run(
      lastInsertRowid,
    );
    db.prepare("DELETE FROM journal_entries WHERE id = ?").run(lastInsertRowid);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: 0 });
  });

  it("the gateway's connection makes its directory and writes through the slot", async () => {
    const file = path.join(directory, "state", JOURNAL_DB_FILENAME);
    setJournalDbPathForTests(file);
    await runJournalDbWrite(() => getJournalDb().prepare(insertEntry).run("waiting"));
    expect(fs.existsSync(file)).toBe(true);
    expect(getJournalDb().prepare("SELECT status FROM journal_entries").get()).toEqual({ status: "waiting" });
  });
});
