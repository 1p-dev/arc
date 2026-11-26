import { describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/**
 * A task's current status is its latest entry's: a later entry with the same
 * task id, in the same project, supersedes the earlier one's status, entries
 * stay as written, and reads show where each task stands now (protocol test
 * 3, 2026-11-16: an entry written `waiting` stayed `waiting` for good).
 */

type Who = (typeof ARC)[keyof typeof ARC];

function journal(
  clock: () => number = (() => {
    let at = 1_000;
    return () => (at += 1);
  })(),
) {
  const { db, store } = memoryJournal();
  return { db, deps: arcServiceDeps(store, clock) };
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

function read(deps: JournalServiceDeps, raw: Record<string, unknown>, reader: Who = ARC.manager) {
  const result = queryJournal(
    { readerSessionKey: reader.sessionKey, raw: { scope: "tree", ...raw }, maxBytes: 100_000 },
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

    // By default a read shows each task where it stands now; history adds what came before.
    expect(read(deps, { taskId: "R-a1b2" })).toEqual([["Answered: email.", "completed", null]]);
    expect(read(deps, { taskId: "R-a1b2", history: true })).toEqual([
      ["Answered: email.", "completed", null],
      ["Asked: email or phone?", "waiting", "completed"],
    ]);
    expect(read(deps, {})).toEqual([
      ["Answered: email.", "completed", null],
      ["Waiting on the review", "waiting", null],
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
    expect(read(deps, { taskId: "T-c3d4", history: true })).toEqual([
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

  it("goes by the order of writing, so a clock that steps back does not reopen a closed task", async () => {
    const times = [5_000, 4_000];
    const { deps } = journal(() => times.shift() ?? 0);
    await write(deps, ARC.worker1, "waiting", "R-e5f6", "Asked");
    await write(deps, ARC.worker1, "completed", "R-e5f6", "Answered");
    expect(read(deps, { status: "waiting" })).toEqual([]);
    expect(read(deps, { status: "completed" })).toEqual([["Answered", "completed", null]]);
  });

  it("reopens a task with a later entry, and is seen from a branch the later entry is not in", async () => {
    const { deps } = journal();
    await write(deps, ARC.worker1, "completed", "T-7", "Done");
    await write(deps, ARC.manager, "active", "T-7", "Reopened: one more case");
    expect(read(deps, { status: "completed" })).toEqual([]);
    // The worker's own branch holds only its entry, which shows where the task stands now.
    expect(read(deps, { taskId: "T-7", scope: "branch" }, ARC.worker1)).toEqual([]);
    expect(read(deps, { taskId: "T-7", scope: "branch", history: true }, ARC.worker1)).toEqual([
      ["Done", "completed", "active"],
    ]);
    const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
    const result = await tool.execute("", { action: "read", taskId: "T-7", history: true });
    const answer = JSON.parse((result.content[0] as { text: string }).text) as { entries: unknown[] };
    expect(answer.entries).toMatchObject([{ status: "completed", currentStatus: "active", taskId: "T-7" }]);
  });

  it("holds for entries not yet tagged with a project, among themselves", async () => {
    const { db, deps } = journal();
    const insert = db.prepare(
      `INSERT INTO journal_entries (at, who, session_key, root_key, status, task_id, note) VALUES (?, 'w', ?, ?, ?, 'T-old', ?)`,
    );
    insert.run(1, ARC.worker1.sessionKey, ARC.main.sessionKey, "waiting", "old wait");
    insert.run(2, ARC.worker1.sessionKey, ARC.main.sessionKey, "completed", "old done");
    expect(read(deps, { taskId: "T-old", project: "all", history: true })).toEqual([
      ["old done", "completed", null],
      ["old wait", "waiting", "completed"],
    ]);
  });

  it("is taken at the read's resolution: a summary keeps a task's milestone when its steps came after", async () => {
    const { deps } = journal();
    const at = (scale: string, status: string, note: string) =>
      appendJournalEntry(
        {
          sessionKey: ARC.manager.sessionKey,
          raw: { kind: "status", scale, urgency: "routine", status, note, taskId: "T-9" },
          idemKey: null,
        },
        deps,
      );
    await at("milestone", "active", "Leaflet under way");
    await at("step", "completed", "Part 1 drafted");
    expect(read(deps, { minScale: "milestone" })).toEqual([["Leaflet under way", "active", null]]);
    expect(read(deps, {})).toEqual([["Part 1 drafted", "completed", null]]);
  });

  it("is ended at every resolution by a later end at task scale or above, though the read still shows its own row", async () => {
    // A-1126-18, 26 Nov 2026: the milestone summary kept reading a task that had been closed at task scale as active.
    const { deps } = journal();
    const at = (scale: string, status: string, note: string, taskId = "T-9") =>
      appendJournalEntry(
        {
          sessionKey: ARC.manager.sessionKey,
          raw: { kind: "status", scale, urgency: "routine", status, note, taskId },
          idemKey: null,
        },
        deps,
      );
    await at("milestone", "active", "Leaflet under way");
    await at("task", "completed", "Leaflet done");
    // The summary still shows its milestone row, and says the task is completed now.
    expect(read(deps, { minScale: "milestone" })).toEqual([["Leaflet under way", "active", "completed"]]);
    // A read of what is active at that scale no longer lists it; a read of every scale shows the end itself.
    expect(read(deps, { minScale: "milestone", status: "active" })).toEqual([]);
    expect(read(deps, {})).toEqual([["Leaflet done", "completed", null]]);
    // With history, the milestone row says the same.
    expect(read(deps, { minScale: "milestone", history: true })).toEqual([
      ["Leaflet under way", "active", "completed"],
    ]);

    // A stop or a failure ends it too; a reopening after the end, at task scale, opens it again.
    await at("milestone", "active", "Poster under way", "T-10");
    await at("task", "failed", "Poster failed", "T-10");
    await at("milestone", "active", "Banner under way", "T-11");
    await at("task", "stopped", "Banner stopped", "T-11");
    await at("task", "active", "Banner back on", "T-11");
    expect(read(deps, { minScale: "milestone", status: "active" })).toEqual([["Banner under way", "active", null]]);
    expect(read(deps, { minScale: "milestone", taskId: "T-10" })).toEqual([["Poster under way", "active", "failed"]]);
  });

  it("is not ended by a step's end: a step completing is progress within the task", async () => {
    const { deps } = journal();
    const at = (scale: string, status: string, note: string) =>
      appendJournalEntry(
        {
          sessionKey: ARC.manager.sessionKey,
          raw: { kind: "status", scale, urgency: "routine", status, note, taskId: "T-12" },
          idemKey: null,
        },
        deps,
      );
    await at("milestone", "active", "Guide under way");
    await at("step", "completed", "Chapter 1 drafted");
    expect(read(deps, { minScale: "milestone", status: "active" })).toEqual([["Guide under way", "active", null]]);
  });

  it("is ended by a later end only as of a read's until", async () => {
    const { deps } = journal();
    const at = (scale: string, status: string, note: string) =>
      appendJournalEntry(
        {
          sessionKey: ARC.manager.sessionKey,
          raw: { kind: "status", scale, urgency: "routine", status, note, taskId: "T-13" },
          idemKey: null,
        },
        deps,
      );
    await at("milestone", "active", "Map under way");
    await at("task", "completed", "Map done");
    // Written at 1001 and 1002: as of 1001 the end had not come.
    expect(read(deps, { minScale: "milestone", until: 1_001 })).toEqual([["Map under way", "active", null]]);
    expect(read(deps, { minScale: "milestone", until: 1_002 })).toEqual([["Map under way", "active", "completed"]]);
  });

  it("is taken as of a read's until: the past shows where each task stood then", async () => {
    const { deps } = journal();
    await write(deps, ARC.worker1, "waiting", "R-1", "Asked");
    await write(deps, ARC.worker1, "completed", "R-1", "Answered");
    // The two were written at 1001 and 1002.
    expect(read(deps, { until: 1_001 })).toEqual([["Asked", "waiting", null]]);
    expect(read(deps, {})).toEqual([["Answered", "completed", null]]);
  });
});
