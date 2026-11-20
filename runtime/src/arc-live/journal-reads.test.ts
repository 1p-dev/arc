import { describe, expect, it } from "vitest";
import { entry, memoryJournal } from "../journal/journal.test-helpers.js";
import type { NewJournalEntry } from "../journal/store.js";
import { readLatestEntries, readWaitingEntries } from "./journal-reads.js";

/**
 * The journal reads behind `arc.tree` and `arc.waiting`: each session's latest
 * entry, and every task whose latest entry is waiting or blocked. Both leave
 * out the runtime's own rows, and a task's status is its latest entry's, by
 * any writer in the same project.
 */

const W1 = "agent:main:subagent:w1";
const W2 = "agent:main:subagent:w2";
const MGR = "agent:main:subagent:mgr";
const STRANGER = "agent:other:subagent:x";

async function journalWith(rows: Array<Partial<NewJournalEntry>>) {
  const { db, store } = memoryJournal();
  for (const row of rows) {
    await store.append(entry(row));
  }
  return db;
}

describe("readLatestEntries", () => {
  it("gives each session its newest entry, none for a session that never wrote, and never a runtime row", async () => {
    const db = await journalWith([
      { sessionKey: W1, at: 100, note: "first" },
      { sessionKey: W1, at: 300, note: "newest", kind: "event", status: "waiting", taskId: "T-1" },
      { sessionKey: W1, at: 400, note: "the runtime's", runtime: true },
      { sessionKey: W2, at: 200, note: "only" },
    ]);
    const latest = readLatestEntries(db, [W1, W2, "agent:main:subagent:silent"]);
    expect(latest.get(W1)).toEqual({
      id: expect.any(Number),
      at: 300,
      kind: "event",
      status: "waiting",
      taskId: "T-1",
      note: "newest",
    });
    expect(latest.get(W2)?.note).toBe("only");
    expect(latest.has("agent:main:subagent:silent")).toBe(false);
  });
});

describe("readWaitingEntries", () => {
  it("lists each task whose latest entry waits or is blocked, newest first", async () => {
    const db = await journalWith([
      { sessionKey: W1, at: 100, status: "waiting", taskId: "T-1", note: "which DB?" },
      { sessionKey: W2, at: 200, status: "blocked", taskId: "T-2", note: "no key" },
      { sessionKey: W2, at: 300, status: "active", taskId: "T-3", note: "working" },
    ]);
    const { items, truncated } = readWaitingEntries(db, [W1, W2], 10);
    expect(truncated).toBe(false);
    expect(items.map((item) => [item.taskId, item.status, item.sessionKey])).toEqual([
      ["T-2", "blocked", W2],
      ["T-1", "waiting", W1],
    ]);
  });

  it("drops a wait a later entry of its task closed, whoever wrote it", async () => {
    const db = await journalWith([
      { sessionKey: W1, at: 100, status: "waiting", taskId: "T-1" },
      { sessionKey: MGR, at: 200, status: "completed", taskId: "T-1" },
    ]);
    expect(readWaitingEntries(db, [W1, MGR], 10).items).toEqual([]);
  });

  it("keeps a task's status to its project: a closing entry in another project does not close it", async () => {
    const db = await journalWith([
      { sessionKey: W1, at: 100, status: "waiting", taskId: "T-1", project: "proj-a" },
      { sessionKey: STRANGER, at: 200, status: "completed", taskId: "T-1", project: "proj-b" },
    ]);
    expect(readWaitingEntries(db, [W1], 10).items.map((item) => item.taskId)).toEqual(["T-1"]);
  });

  it("reads a wait that names no task as the session's own word, until it writes another that names none", async () => {
    const db = await journalWith([
      { sessionKey: W1, at: 100, status: "waiting", note: "stuck" },
      { sessionKey: W2, at: 100, status: "waiting", note: "old" },
      { sessionKey: W2, at: 200, status: "active", note: "unstuck" },
      { sessionKey: W2, at: 300, status: "active", taskId: "T-9", note: "a task's" },
    ]);
    expect(readWaitingEntries(db, [W1, W2], 10).items.map((item) => item.note)).toEqual(["stuck"]);
  });

  it("lists only the sessions it is given, and never a runtime row", async () => {
    const db = await journalWith([
      { sessionKey: STRANGER, at: 100, status: "waiting", taskId: "T-x" },
      { sessionKey: W1, at: 200, status: "waiting", taskId: "T-r", runtime: true },
    ]);
    expect(readWaitingEntries(db, [W1], 10).items).toEqual([]);
    expect(readWaitingEntries(db, [], 10)).toEqual({ items: [], truncated: false });
  });

  it("says when the limit or the walk cut the list", async () => {
    const db = await journalWith(
      [1, 2, 3].map((n) => ({ sessionKey: W1, at: n * 100, status: "waiting" as const, taskId: `T-${n}` })),
    );
    const byLimit = readWaitingEntries(db, [W1], 2);
    expect(byLimit.items.map((item) => item.taskId)).toEqual(["T-3", "T-2"]);
    expect(byLimit.truncated).toBe(true);
    const byWalk = readWaitingEntries(db, [W1], 10, 1);
    expect(byWalk.items.map((item) => item.taskId)).toEqual(["T-3"]);
    expect(byWalk.truncated).toBe(true);
  });
});
