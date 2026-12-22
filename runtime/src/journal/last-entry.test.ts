import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ensureJournalSchema } from "../player-one-db/journal-schema.js";
import { lastJournalEntryAt, latestOwnJournalEntry } from "./last-entry.js";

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

describe("a session's own newest journal entry", () => {
  it("is its status, task and headline, never its note, leaving out runtime rows, and nothing when it never wrote", () => {
    const db = journal();
    const insert = db.prepare(
      `INSERT INTO journal_entries (at, who, session_key, root_key, status, note, runtime, task_id, headline)
       VALUES (?, 'w', ?, 'root', ?, 'private note', ?, ?, ?)`,
    );
    insert.run(100, "agent:claude:acp:a", "active", 0, "T-1", "Started");
    insert.run(300, "agent:claude:acp:a", "waiting", 0, "T-1", "Waiting on the desk");
    insert.run(500, "agent:claude:acp:a", "completed", 1, "T-run", null);

    expect(latestOwnJournalEntry("agent:claude:acp:a", db)).toEqual({
      status: "waiting",
      taskId: "T-1",
      headline: "Waiting on the desk",
    });
    expect(latestOwnJournalEntry("agent:claude:acp:nobody", db)).toBeUndefined();
    // On one task: its newest own entry there, none on a task it never wrote, and runtime rows still left out.
    insert.run(400, "agent:claude:acp:a", "active", 0, "T-2", "Second task");
    insert.run(450, "agent:claude:acp:b", "completed", 0, "T-1", "Another session");
    expect(latestOwnJournalEntry("agent:claude:acp:a", db, "T-1")).toEqual({
      status: "waiting",
      taskId: "T-1",
      headline: "Waiting on the desk",
    });
    expect(latestOwnJournalEntry("agent:claude:acp:a", db, "T-run")).toBeUndefined();
    expect(latestOwnJournalEntry("agent:claude:acp:a", db, "T-none")).toBeUndefined();
  });
});
