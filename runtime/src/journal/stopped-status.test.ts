import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ensureJournalSchema, JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal } from "./service.js";

/**
 * A status of its own for a task that was stopped or called off (test arc 7,
 * 2026-11-11: workers wrote `completed` for stopped tasks, and the skills'
 * stand-in, `waiting` with a note starting "stopped", reads as a real wait to
 * a program). journal.db's status CHECK takes it from schema 4, and a file
 * written before is rebuilt once to take it.
 */

const WRITE = { kind: "status", scale: "task", urgency: "routine", note: "stopped, nothing lost" } as const;

describe("a stopped task", () => {
  it("is written with its own status, and a read by that status finds it and nothing else", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    for (const status of ["stopped", "waiting", "completed"]) {
      const written = await appendJournalEntry(
        {
          sessionKey: ARC.worker1.sessionKey,
          raw: { ...WRITE, status, taskId: `t-${status}`, note: status },
          idemKey: null,
        },
        deps,
      );
      expect(written).toMatchObject({ ok: true });
    }
    const read = queryJournal({ readerSessionKey: null, raw: { status: "stopped" }, maxBytes: 100_000 }, deps);
    expect(read.ok && read.page.entries.map((entry) => [entry.status, entry.note])).toEqual([["stopped", "stopped"]]);
  });
});

/** journal.db as schema 3 left it: five statuses, the later columns added, its indexes, files and teams. */
function versionThreeFile(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE journal_entries (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
      manager_key TEXT, root_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'completed', 'failed')),
      task_id TEXT, note TEXT NOT NULL, idem_key TEXT);
    ALTER TABLE journal_entries ADD COLUMN role TEXT CHECK (role IN ('manager', 'worker'));
    ALTER TABLE journal_entries ADD COLUMN teams TEXT;
    ALTER TABLE journal_entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'status' CHECK (kind IN ('status', 'event'));
    ALTER TABLE journal_entries ADD COLUMN scale TEXT NOT NULL DEFAULT 'task'
      CHECK (scale IN ('step', 'task', 'milestone', 'goal'));
    ALTER TABLE journal_entries ADD COLUMN urgency TEXT NOT NULL DEFAULT 'routine'
      CHECK (urgency IN ('routine', 'notable', 'major', 'emergency'));
    ALTER TABLE journal_entries ADD COLUMN arc TEXT;
    CREATE INDEX idx_journal_entries_status ON journal_entries(status, at, id);
    CREATE INDEX idx_journal_entries_arc ON journal_entries(arc, at, id) WHERE arc IS NOT NULL;
    CREATE TABLE journal_files (
      entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (entry_id, path));
    CREATE TABLE journal_teams (
      team TEXT NOT NULL, at INTEGER NOT NULL, entry_id INTEGER NOT NULL, PRIMARY KEY (team, at, entry_id)
    ) WITHOUT ROWID;
    CREATE TRIGGER journal_entries_teams_insert AFTER INSERT ON journal_entries WHEN NEW.teams IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO journal_teams (team, at, entry_id)
        SELECT value, NEW.at, NEW.id FROM json_each(NEW.teams) WHERE type = 'text';
    END;
    CREATE TRIGGER journal_entries_teams_delete AFTER DELETE ON journal_entries WHEN json_valid(OLD.teams)
    BEGIN
      DELETE FROM journal_teams
       WHERE team IN (SELECT value FROM json_each(OLD.teams)) AND at = OLD.at AND entry_id = OLD.id;
    END;
    INSERT INTO journal_entries (id, at, who, session_key, root_key, status, note, role, teams, kind, scale, urgency, arc)
      VALUES (7, 500, 'w1', 'agent:main:subagent:w1', 'agent:main:main', 'waiting', 'stopped, the old way',
              'worker', '["team-a"]', 'status', 'task', 'routine', 'agent:main:main');
    INSERT INTO journal_files (entry_id, at, path, name) VALUES (7, 500, 'src/a.ts', 'a.ts');
    PRAGMA user_version = 3;
  `);
  return db;
}

const TABLE_SQL = "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'journal_entries'";
const TABLE_INDEXES = "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'journal_entries'";
const INSERT = `INSERT INTO journal_entries (at, who, session_key, root_key, status, note, teams)
  VALUES (900, 'w1', 'agent:main:subagent:w1', 'agent:main:main', ?, 'n', '["team-b"]')`;

const tableSql = (db: DatabaseSync): string => (db.prepare(TABLE_SQL).get() as { sql: string }).sql;

describe("a version 3 journal.db", () => {
  it("is rebuilt once to take the new status, keeping every entry, its id, its files and its teams", () => {
    const db = versionThreeFile();
    ensureJournalSchema(db);

    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(
      db.prepare("SELECT id, status, note, role, teams, arc, project, runtime FROM journal_entries").all(),
    ).toEqual([
      {
        id: 7,
        status: "waiting",
        note: "stopped, the old way",
        role: "worker",
        teams: '["team-a"]',
        arc: "agent:main:main",
        project: null,
        // An agent's status, not one of the runtime's rows: it stays the agent's through the rebuild.
        runtime: 0,
      },
    ]);
    expect(db.prepare("SELECT entry_id, path FROM journal_files").all()).toEqual([{ entry_id: 7, path: "src/a.ts" }]);
    expect(db.prepare("SELECT team, entry_id FROM journal_teams").all()).toEqual([{ team: "team-a", entry_id: 7 }]);

    // The new status is taken and a status nobody knows is still refused by the table.
    const insert = db.prepare(INSERT);
    const { lastInsertRowid } = insert.run("stopped");
    expect(() => insert.run("done")).toThrow(/CHECK constraint failed/);

    // The indexes and triggers the old table took with it are back.
    const indexes = (db.prepare(TABLE_INDEXES).all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(["idx_journal_entries_status", "idx_journal_entries_arc", "idx_journal_entries_project"]),
    );
    expect(db.prepare("SELECT team FROM journal_teams WHERE entry_id = ?").all(lastInsertRowid)).toEqual([
      { team: "team-b" },
    ]);

    // The cascade still reaches the files, and the delete trigger the team rows.
    db.prepare("DELETE FROM journal_entries WHERE id = 7").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_teams WHERE entry_id = 7").get()).toEqual({ n: 0 });
  });

  it("is not rebuilt again by an open that repeats the upgrade", () => {
    const db = versionThreeFile();
    ensureJournalSchema(db);
    const after = tableSql(db);
    db.exec("PRAGMA user_version = 3");
    ensureJournalSchema(db);
    expect(tableSql(db)).toBe(after);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get()).toEqual({ n: 1 });
  });
});
