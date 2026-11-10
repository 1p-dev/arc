import { DatabaseSync } from "node:sqlite";
import { ensureJournalSchema } from "../player-one-db/journal-schema.js";
import { JOURNAL_LIMITS, type JournalReadFilters } from "./fields.js";
import { createJournalStore, type JournalStore, type NewJournalEntry } from "./store.js";

/** A journal on its own in-memory database, writing synchronously in place of the write slot. */
export function memoryJournal(): { db: DatabaseSync; store: JournalStore } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  ensureJournalSchema(db);
  const store = createJournalStore({ db: () => db, write: async (run) => run() });
  return { db, store };
}

export function entry(overrides: Partial<NewJournalEntry> = {}): NewJournalEntry {
  return {
    at: 1_000,
    who: "worker-1",
    sessionKey: "agent:main:subagent:w1",
    managerKey: "agent:main:subagent:m1",
    rootKey: "agent:main:main",
    status: "active",
    taskId: null,
    note: "working",
    files: [],
    idemKey: null,
    ...overrides,
  };
}

export function readFilters(overrides: Partial<JournalReadFilters> = {}): JournalReadFilters {
  return {
    scope: "all",
    sinceMs: null,
    untilMs: null,
    status: null,
    file: null,
    taskId: null,
    who: null,
    text: null,
    limit: JOURNAL_LIMITS.defaultLimit,
    cursor: null,
    ...overrides,
  };
}

/** Many rows fast, straight into the table: for walks and plans, not for the write path. */
export function seedRows(db: DatabaseSync, count: number, shape: (index: number) => Partial<NewJournalEntry>): void {
  const insert = db.prepare(
    `INSERT INTO journal_entries (at, who, session_key, manager_key, root_key, status, task_id, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const file = db.prepare("INSERT INTO journal_files (entry_id, at, path, name) VALUES (?, ?, ?, ?)");
  db.exec("BEGIN");
  for (let index = 0; index < count; index += 1) {
    const row = entry({ at: 1_000 + index, ...shape(index) });
    const { lastInsertRowid } = insert.run(
      row.at,
      row.who,
      row.sessionKey,
      row.managerKey,
      row.rootKey,
      row.status,
      row.taskId,
      row.note,
    );
    for (const path of row.files) {
      file.run(lastInsertRowid, row.at, path, path.split("/").at(-1) ?? path);
    }
  }
  db.exec("COMMIT");
}
