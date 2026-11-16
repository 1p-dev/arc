import { describe, expect, it } from "vitest";
import { entry, memoryJournal, readFilters, seedRows } from "./journal.test-helpers.js";
import type { JournalScopeResolved } from "./query-plan.js";
import { JOURNAL_SCAN_ROWS } from "./read-page.js";

const ALL: JournalScopeResolved = { kind: "all" };
const BIG = 1_000_000;

describe("the journal store", () => {
  it("an entry comes back with its files in the order they were written", async () => {
    const { store } = memoryJournal();
    const written = await store.append(entry({ files: ["b/z.ts", "a/y.ts"], taskId: "t-1" }));
    const page = store.readPage({ filters: readFilters(), scope: ALL, maxBytes: BIG });
    expect(page.entries).toEqual([
      {
        id: written.id,
        at: 1_000,
        who: "worker-1",
        sessionKey: "agent:main:subagent:w1",
        managerKey: "agent:main:subagent:m1",
        rootKey: "agent:main:main",
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "active",
        taskId: "t-1",
        files: ["b/z.ts", "a/y.ts"],
        note: "working",
        role: null,
        teams: [],
        arc: null,
        project: "proj-build",
        currentStatus: null,
        runtime: false,
      },
    ]);
    expect(page.next).toBeNull();
  });

  it("a repeated write with the same idempotency key lands once", async () => {
    const { db, store } = memoryJournal();
    const first = await store.append(entry({ idemKey: "call-1", files: ["a.ts"] }));
    const again = await store.append(entry({ idemKey: "call-1", files: ["a.ts"], note: "retried" }));
    expect(again).toEqual({ id: first.id, at: first.at, duplicate: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: 1 });
  });

  it("the same idempotency key from another session is another entry", async () => {
    const { store } = memoryJournal();
    await store.append(entry({ idemKey: "call-1" }));
    const other = await store.append(entry({ idemKey: "call-1", sessionKey: "agent:main:subagent:w2" }));
    expect(other.duplicate).toBe(false);
  });

  it("a write that fails part way leaves nothing behind", async () => {
    const { db, store } = memoryJournal();
    // The parser removes a repeated path; past it, the second file row breaks
    // the primary key after the entry row is already in.
    await expect(store.append(entry({ files: ["a.ts", "a.ts"] }))).rejects.toThrow(/UNIQUE|PRIMARY KEY/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: 0 });
    expect(db.isTransaction).toBe(false);
  });

  it("reads come back newest first and page with a cursor until the end", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, 45, () => ({}));
    const seen: number[] = [];
    let cursor = null;
    for (let pageNo = 0; pageNo < 5; pageNo += 1) {
      const page = store.readPage({ filters: readFilters({ limit: 20, cursor }), scope: ALL, maxBytes: BIG });
      seen.push(...page.entries.map((e) => e.at));
      cursor = page.next;
      if (!cursor) {
        break;
      }
    }
    expect(seen).toHaveLength(45);
    expect(seen).toEqual([...seen].toSorted((a, b) => b - a));
    expect(new Set(seen).size).toBe(45);
  });

  it("entries written in the same millisecond page without loss or repeat", () => {
    const { db, store } = memoryJournal();
    seedRows(db, 12, (index) => ({ at: index < 7 ? 500 : 600 }));
    const ids: number[] = [];
    let cursor = null;
    do {
      const page = store.readPage({ filters: readFilters({ limit: 5, cursor }), scope: ALL, maxBytes: BIG });
      ids.push(...page.entries.map((e) => e.id));
      cursor = page.next;
    } while (cursor);
    expect(ids).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it("a filter that matches nothing stops after the scan window and hands back a cursor", () => {
    const { db, store } = memoryJournal();
    seedRows(db, JOURNAL_SCAN_ROWS * 2 + 10, () => ({}));
    const first = store.readPage({ filters: readFilters({ text: "absent" }), scope: ALL, maxBytes: BIG });
    expect(first.entries).toEqual([]);
    expect(first.scanned).toBe(JOURNAL_SCAN_ROWS);
    expect(first.windowFull).toBe(true);
    expect(first.next).not.toBeNull();
    const second = store.readPage({
      filters: readFilters({ text: "absent", cursor: first.next }),
      scope: ALL,
      maxBytes: BIG,
    });
    expect(second.scanned).toBe(JOURNAL_SCAN_ROWS);
    const third = store.readPage({
      filters: readFilters({ text: "absent", cursor: second.next }),
      scope: ALL,
      maxBytes: BIG,
    });
    expect(third.scanned).toBe(10);
    expect(third.next).toBeNull();
  });

  it("a page stops at its byte budget, keeps at least one entry, and resumes after the last it kept", async () => {
    const { store } = memoryJournal();
    for (let index = 0; index < 5; index += 1) {
      await store.append(entry({ at: 1_000 + index, note: "x".repeat(900) }));
    }
    const page = store.readPage({ filters: readFilters(), scope: ALL, maxBytes: 2_500 });
    expect(page.entries.map((e) => e.at)).toEqual([1_004, 1_003]);
    expect(page.next).toEqual({ at: 1_003, id: page.entries[1].id });
    const tiny = store.readPage({ filters: readFilters(), scope: ALL, maxBytes: 10 });
    expect(tiny.entries).toHaveLength(1);
  });

  it("a branch read keeps only the branch's sessions, and a tree read only the tree", () => {
    const { db, store } = memoryJournal();
    seedRows(db, 30, (index) => ({
      sessionKey: `agent:main:subagent:w${index % 3}`,
      rootKey: index % 5 === 0 ? "agent:main:elsewhere" : "agent:main:main",
    }));
    const branch: JournalScopeResolved = {
      kind: "branch",
      rootKey: "agent:main:main",
      sessionKeys: ["agent:main:subagent:w1"],
    };
    const inBranch = store.readPage({ filters: readFilters({ limit: 100 }), scope: branch, maxBytes: BIG });
    expect(inBranch.entries.length).toBeGreaterThan(0);
    expect(new Set(inBranch.entries.map((e) => e.sessionKey))).toEqual(new Set(["agent:main:subagent:w1"]));
    expect(inBranch.entries.every((e) => e.rootKey === "agent:main:main")).toBe(true);
    const tree = store.readPage({
      filters: readFilters({ limit: 100 }),
      scope: { kind: "tree", rootKey: "agent:main:elsewhere" },
      maxBytes: BIG,
    });
    expect(tree.entries).toHaveLength(6);
  });

  it("a file filter finds entries by file name, or by the tail of a path at a segment boundary", async () => {
    const { store } = memoryJournal();
    await store.append(entry({ at: 1, files: ["runtime/src/journal/store.ts"] }));
    await store.append(entry({ at: 2, files: ["runtime/src/sessions/store.ts"] }));
    await store.append(entry({ at: 3, files: ["runtime/src/journal/bstore.ts"] }));
    const read = (file: string) =>
      store.readPage({ filters: readFilters({ file }), scope: ALL, maxBytes: BIG }).entries.map((e) => e.at);
    expect(read("store.ts")).toEqual([2, 1]);
    expect(read("journal/store.ts")).toEqual([1]);
    expect(read("runtime/src/sessions/store.ts")).toEqual([2]);
    expect(read("rnal/store.ts")).toEqual([]);
  });

  it("an entry naming two files of the same name is returned once", async () => {
    const { store } = memoryJournal();
    await store.append(entry({ files: ["a/index.ts", "b/index.ts"] }));
    const page = store.readPage({ filters: readFilters({ file: "index.ts" }), scope: ALL, maxBytes: BIG });
    expect(page.entries).toHaveLength(1);
  });

  it("the time range, status, task, writer and text filters each narrow the page", async () => {
    const { store } = memoryJournal();
    await store.append(
      entry({ at: 10, status: "blocked", taskId: "t-9", who: "builder", note: "Waiting on the DEPLOY lock" }),
    );
    await store.append(entry({ at: 20, status: "active" }));
    await store.append(entry({ at: 30, status: "blocked" }));
    const ats = (overrides: Parameters<typeof readFilters>[0]) =>
      store.readPage({ filters: readFilters(overrides), scope: ALL, maxBytes: BIG }).entries.map((e) => e.at);
    expect(ats({ sinceMs: 15, untilMs: 30 })).toEqual([30, 20]);
    expect(ats({ status: "blocked" })).toEqual([30, 10]);
    expect(ats({ taskId: "t-9" })).toEqual([10]);
    expect(ats({ who: "builder" })).toEqual([10]);
    expect(ats({ text: "deploy lock" })).toEqual([10]);
  });

  it("the prune deletes old entries in bounded batches, oldest first, with their files", async () => {
    const { db, store } = memoryJournal();
    seedRows(db, 25, (index) => ({ files: [`f${index}.ts`] }));
    const prune = () => store.pruneBatch({ boundary: { at: 1_020, id: 21 }, batch: 8 });
    expect(await prune()).toEqual({ deleted: 8 });
    expect(db.prepare("SELECT MIN(at) AS at FROM journal_entries").get()).toEqual({ at: 1_008 });
    expect(await prune()).toEqual({ deleted: 8 });
    expect(await prune()).toEqual({ deleted: 4 });
    expect(await prune()).toEqual({ deleted: 0 });
    expect(db.prepare("SELECT MIN(at) AS at, COUNT(*) AS n FROM journal_entries").get()).toEqual({ at: 1_020, n: 5 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_files").get()).toEqual({ n: 5 });
  });
});
