import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureJournalSchema, JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { getSessionProjectIds } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { getJournalDb, setJournalDbPathForTests } from "./database.js";
import { memoryJournal, readFilters } from "./journal.test-helpers.js";
import { tagUntaggedJournalEntries } from "./project-backfill.js";

/**
 * Entries written before the journal stamped projects still read: each is
 * tagged once, when the journal opens, with the project its writer is filed
 * under now (`project-backfill.ts`), so a reader's default keeps finding them.
 */

const W1 = "agent:main:subagent:w1";
const W2 = "agent:main:subagent:w2";

/** A version 4 journal: the table as it was before projects, with two writers' entries. */
function versionFourFile(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE journal_entries (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
      manager_key TEXT, root_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'stopped', 'completed', 'failed')),
      task_id TEXT, note TEXT NOT NULL, idem_key TEXT, role TEXT, teams TEXT,
      kind TEXT NOT NULL DEFAULT 'status', scale TEXT NOT NULL DEFAULT 'task',
      urgency TEXT NOT NULL DEFAULT 'routine', arc TEXT
    );
    INSERT INTO journal_entries (at, who, session_key, root_key, status, note)
      VALUES (1, 'w1', '${W1}', 'agent:main:main', 'active', 'one'),
             (2, 'w2', '${W2}', 'agent:main:main', 'active', 'two'),
             (3, 'w1', '${W1}', 'agent:main:main', 'completed', 'three');
    PRAGMA user_version = 4;
  `);
  db.close();
}

// The real filings, with a way to make 1p.db out of reach for one call.
vi.mock("../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projects/store.js")>();
  return { ...actual, getSessionProjectIds: vi.fn(actual.getSessionProjectIds) };
});

let directory: string | null = null;
let open: DatabaseSync | null = null;

afterEach(() => {
  setJournalDbPathForTests(null);
  open?.close();
  open = null;
  if (directory) {
    fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  }
});

function oldFile(): string {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-project-"));
  const file = path.join(directory, "journal.db");
  versionFourFile(file);
  return file;
}

describe("entries written before projects were stamped", () => {
  it("an upgraded file gains the project column and its index, the old entries untagged until tagged", () => {
    open = new DatabaseSync(oldFile());
    ensureJournalSchema(open);
    expect(open.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
    expect(open.prepare("SELECT project FROM journal_entries").all()).toEqual([
      { project: null },
      { project: null },
      { project: null },
    ]);
    const indexes = open.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all();
    expect(indexes).toEqual(expect.arrayContaining([{ name: "idx_journal_entries_project" }]));
  });

  it("are each tagged with their writer's project, once: a second pass finds nothing and reads no filing", () => {
    open = new DatabaseSync(oldFile());
    ensureJournalSchema(open);
    const filings = vi.fn((keys: string[]) => new Map(keys.map((key) => [key, key === W1 ? "proj-a" : "proj-b"])));
    expect(tagUntaggedJournalEntries(open, filings)).toBe(3);
    expect(filings).toHaveBeenCalledWith(expect.arrayContaining([W1, W2]));
    expect(open.prepare("SELECT session_key, project FROM journal_entries ORDER BY id").all()).toEqual([
      { session_key: W1, project: "proj-a" },
      { session_key: W2, project: "proj-b" },
      { session_key: W1, project: "proj-a" },
    ]);
    expect(tagUntaggedJournalEntries(open, filings)).toBe(0);
    expect(filings).toHaveBeenCalledTimes(1);
  });

  it("are tagged when the gateway's connection opens the file, with the default project for a chat filed under none", () => {
    setJournalDbPathForTests(oldFile());
    const rows = getJournalDb().prepare("SELECT project FROM journal_entries").all();
    expect(rows).toEqual([
      { project: DEFAULT_PROJECT_ID },
      { project: DEFAULT_PROJECT_ID },
      { project: DEFAULT_PROJECT_ID },
    ]);
  });

  it("a tagging that fails leaves the journal working and the entries untagged, and the next open tags them", () => {
    const file = oldFile();
    vi.mocked(getSessionProjectIds).mockImplementationOnce(() => {
      throw new Error("1p.db out of reach");
    });
    setJournalDbPathForTests(file);
    expect(getJournalDb().prepare("SELECT DISTINCT project FROM journal_entries").all()).toEqual([{ project: null }]);
    setJournalDbPathForTests(file);
    expect(getJournalDb().prepare("SELECT DISTINCT project FROM journal_entries").all()).toEqual([
      { project: DEFAULT_PROJECT_ID },
    ]);
  });

  it("an upgraded file marks the runtime's own rows written before, by their fixed notes, and nothing else", () => {
    open = new DatabaseSync(oldFile());
    open.exec(`
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note, kind, scale)
        VALUES (4, 'w1', '${W1}', 'agent:main:main', 'active', 'Started a task.', 'event', 'task'),
               (5, 'w1', '${W1}', 'agent:main:main', 'completed', 'Finished the task.', 'event', 'task'),
               (6, 'w1', '${W1}', 'agent:main:main', 'stopped', 'Stopped.', 'status', 'task');
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note, kind, scale, task_id)
        VALUES (7, 'w1', '${W1}', 'agent:main:main', 'active', 'Started a task.', 'event', 'task', 'T-1');
      INSERT INTO journal_entries (at, who, session_key, root_key, status, note, kind, scale)
        VALUES (9, 'w1', '${W1}', 'agent:main:main', 'active', 'Finished the task.', 'event', 'task');
    `);
    ensureJournalSchema(open);
    expect(open.prepare("SELECT at, runtime FROM journal_entries ORDER BY at").all()).toEqual([
      { at: 1, runtime: 0 },
      { at: 2, runtime: 0 },
      { at: 3, runtime: 0 },
      { at: 4, runtime: 1 },
      { at: 5, runtime: 1 },
      // A status, an event about a named task, and a note with another status than the runtime gives it are an agent's.
      { at: 6, runtime: 0 },
      { at: 7, runtime: 0 },
      { at: 9, runtime: 0 },
    ]);
    // Once: an agent's row with those words written after the upgrade stays its own.
    open.exec(`INSERT INTO journal_entries (at, who, session_key, root_key, status, note, kind, scale)
      VALUES (8, 'w1', '${W1}', 'agent:main:main', 'stopped', 'Stopped.', 'event', 'task')`);
    open.exec("PRAGMA user_version = 4");
    ensureJournalSchema(open);
    expect(open.prepare("SELECT runtime FROM journal_entries WHERE at = 8").get()).toEqual({ runtime: 0 });
  });

  it("one left untagged is read only by a read of every project", () => {
    const { db: journal, store } = memoryJournal();
    journal
      .prepare("INSERT INTO journal_entries (at, who, session_key, root_key, status, note) VALUES (1, 'w', ?, ?, ?, ?)")
      .run(W1, "agent:main:main", "active", "untagged");
    const page = (project: string | null) =>
      store.readPage({ filters: readFilters(), scope: { kind: "all", project }, maxBytes: 10_000 }).entries;
    expect(page("proj-build")).toEqual([]);
    expect(page(null)).toMatchObject([{ note: "untagged", project: null }]);
  });
});
