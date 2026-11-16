import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/**
 * A task's current status is its latest entry's: a later entry with the same
 * task id, in the same project, supersedes the earlier one's status, entries
 * stay as written, and reads show where each task stands now (protocol test
 * 3, 2026-11-16: an entry written `waiting` stayed `waiting` for good).
 */

type Who = (typeof ARC)[keyof typeof ARC];

function journal() {
  const { db, store } = memoryJournal();
  let clock = 1_000;
  return { db, deps: arcServiceDeps(store, () => (clock += 1)) };
}

async function write(deps: JournalServiceDeps, who: Who, status: string, taskId: string | null, note: string) {
  const written = await appendJournalEntry(
    {
      sessionKey: who.sessionKey,
      raw: { kind: "event", scale: "task", urgency: "notable", status, note, ...(taskId ? { taskId } : {}) },
      idemKey: null,
    },
    deps,
  );
  expect(written.ok).toBe(true);
}

function read(deps: JournalServiceDeps, raw: Record<string, unknown>) {
  const result = queryJournal(
    { readerSessionKey: ARC.manager.sessionKey, raw: { scope: "tree", ...raw }, maxBytes: 100_000 },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.page.entries.map((entry) => [entry.note, entry.status, entry.currentStatus]);
}

describe("a task's current status", () => {
  it("is its latest entry's: the earlier entry shows it, and a status read keeps only the latest", async () => {
    const { db, deps } = journal();
    await write(deps, ARC.worker1, "waiting", "R-a1b2", "Asked: email or phone?");
    await write(deps, ARC.worker2, "waiting", null, "Waiting on the review");
    await write(deps, ARC.worker1, "completed", "R-a1b2", "Answered: email.");

    expect(read(deps, { taskId: "R-a1b2" })).toEqual([
      ["Answered: email.", "completed", null],
      ["Asked: email or phone?", "waiting", "completed"],
    ]);
    // What waits now: the request is answered; an entry naming no task keeps its own status.
    expect(read(deps, { status: "waiting" })).toEqual([["Waiting on the review", "waiting", null]]);
    expect(read(deps, { status: "completed" })).toEqual([["Answered: email.", "completed", null]]);
    // Entries stay as they were written.
    expect(db.prepare("SELECT status FROM journal_entries WHERE task_id = 'R-a1b2' ORDER BY id").all()).toEqual([
      { status: "waiting" },
      { status: "completed" },
    ]);
  });

  it("is moved by any writer's entry, a manager's closing a worker's task", async () => {
    const { deps } = journal();
    await write(deps, ARC.worker1, "blocked", "T-c3d4", "Blocked on the schema");
    await write(deps, ARC.manager, "active", "T-c3d4", "Unblocked: schema agreed");
    expect(read(deps, { status: "blocked" })).toEqual([]);
    expect(read(deps, { taskId: "T-c3d4" })).toEqual([
      ["Unblocked: schema agreed", "active", null],
      ["Blocked on the schema", "blocked", "active"],
    ]);
  });

  it("is not moved by an entry of the same task id in another project", async () => {
    const { deps } = journal();
    await write(deps, ARC.worker1, "waiting", "T-1", "Waiting here");
    await write(deps, ARC.away, "completed", "T-1", "Done elsewhere");
    expect(read(deps, { status: "waiting" })).toEqual([["Waiting here", "waiting", null]]);
    expect(read(deps, { taskId: "T-1", project: "all" })).toEqual([
      ["Done elsewhere", "completed", null],
      ["Waiting here", "waiting", null],
    ]);
  });
});
