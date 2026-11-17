import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ensureJournalSchema } from "../player-one-db/journal-schema.js";
import { lastJournalEntryAt } from "./last-entry.js";

function journal(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  ensureJournalSchema(db);
  return db;
}

function write(db: DatabaseSync, sessionKey: string, at: number, runtime = 0) {
  db.prepare(
    `INSERT INTO journal_entries (at, who, session_key, root_key, status, note, runtime)
     VALUES (?, 'w', ?, 'root', 'active', 'a note', ?)`,
  ).run(at, sessionKey, runtime);
}

describe("when a session last wrote to the journal", () => {
  it("is the time of its newest entry, and nothing for a session that never wrote", () => {
    const db = journal();
    write(db, "agent:claude:acp:a", 100);
    write(db, "agent:claude:acp:a", 300);
    write(db, "agent:claude:acp:a", 200);
    write(db, "agent:claude:acp:b", 900);

    expect(lastJournalEntryAt("agent:claude:acp:a", db)).toBe(300);
    expect(lastJournalEntryAt("agent:claude:acp:nobody", db)).toBeNull();
  });

  it("leaves out the runtime's own task rows: the session did not write those", () => {
    const db = journal();
    write(db, "agent:claude:acp:a", 100);
    write(db, "agent:claude:acp:a", 500, 1);

    expect(lastJournalEntryAt("agent:claude:acp:a", db)).toBe(100);
  });
});
