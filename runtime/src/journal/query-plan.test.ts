import { describe, expect, it } from "vitest";
import type { JournalReadFilters } from "./fields.js";
import { memoryJournal, readFilters, seedRows } from "./journal.test-helpers.js";
import { JOURNAL_PRUNE_DELETE_SQL } from "./prune-batch.js";
import { planJournalScan, type JournalScopeResolved } from "./query-plan.js";

/**
 * Every journal read walks one index, in the order the reader wants, with no
 * sort and no table scan: the operator's "high speed and efficient, and
 * queryable by fields". SQLite's own EXPLAIN QUERY PLAN is the witness, on a
 * table holding rows of every shape, so the planner has a real choice.
 */

const BRANCH: JournalScopeResolved = {
  kind: "branch",
  rootKey: "agent:main:main",
  sessionKeys: ["agent:main:subagent:m1", "agent:main:subagent:w1"],
};
const ONE: JournalScopeResolved = {
  kind: "branch",
  rootKey: "agent:main:main",
  sessionKeys: ["agent:main:subagent:w1"],
};
const TREE: JournalScopeResolved = { kind: "tree", rootKey: "agent:main:main" };
const ALL: JournalScopeResolved = { kind: "all" };
const PROJECT: JournalScopeResolved = { kind: "all", project: "proj-b" };
const BRANCH_IN_PROJECT: JournalScopeResolved = { ...BRANCH, project: "proj-b" };

const { db } = memoryJournal();
seedRows(db, 500, (index) => ({
  rootKey: index % 2 ? "agent:main:main" : "agent:main:other",
  sessionKey: `agent:main:subagent:w${index % 7}`,
  project: `proj-${"abc"[index % 3]}`,
  status: (["active", "waiting", "blocked", "completed", "failed"] as const)[index % 5],
  taskId: index % 3 ? `task-${index % 11}` : null,
  who: `worker-${index % 9}`,
  files: index % 4 ? [`runtime/src/journal/f${index % 13}.ts`] : [],
}));
db.exec("ANALYZE");

function planDetails(filters: JournalReadFilters, scope: JournalScopeResolved): { index: string; details: string[] } {
  const plan = planJournalScan(filters, scope, 2_000);
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${plan.sql}`).all(...plan.params) as Array<{ detail: string }>;
  return { index: plan.index, details: rows.map((row) => row.detail) };
}

const CURSOR = { at: 1_300, id: 300 };

describe("each read walks the index for its most selective filter", () => {
  it.each<[string, Partial<JournalReadFilters>, JournalScopeResolved, string]>([
    ["time alone, everywhere", {}, ALL, "idx_journal_entries_at"],
    ["a time range, everywhere", { sinceMs: 1_100, untilMs: 1_400 }, ALL, "idx_journal_entries_at"],
    ["a status, everywhere", { status: "blocked" }, ALL, "idx_journal_entries_status"],
    ["the caller's branch", {}, BRANCH, "idx_journal_entries_root"],
    ["the caller's branch and a status", { status: "active" }, BRANCH, "idx_journal_entries_root_status"],
    ["a branch of one session", {}, ONE, "idx_journal_entries_session"],
    ["the caller's tree", { sinceMs: 1_200 }, TREE, "idx_journal_entries_root"],
    ["a task", { taskId: "task-3" }, BRANCH, "idx_journal_entries_task"],
    ["a writer", { who: "worker-4" }, ALL, "idx_journal_entries_who"],
    ["a file name", { file: "f3.ts" }, BRANCH, "idx_journal_files_name"],
    ["a file path", { file: "src/journal/f3.ts", status: "active" }, ALL, "idx_journal_files_name"],
    ["text, which no index answers", { text: "deploy" }, ALL, "idx_journal_entries_at"],
    ["one project, everywhere", {}, PROJECT, "idx_journal_entries_project"],
    ["one project and a status, everywhere", { status: "active" }, PROJECT, "idx_journal_entries_project"],
    ["the caller's branch in its project", {}, BRANCH_IN_PROJECT, "idx_journal_entries_root"],
  ])("%s uses %s, in order, with no sort", (_name, overrides, scope, index) => {
    for (const cursor of [null, CURSOR]) {
      const plan = planDetails(readFilters({ ...overrides, cursor }), scope);
      expect(plan.index).toBe(index);
      expect(plan.details.some((detail) => detail.includes(`USING INDEX ${index}`))).toBe(true);
      expect(plan.details.join("\n")).not.toMatch(/TEMP B-TREE/);
      // The only way into journal_entries other than the driving index is its primary key.
      for (const detail of plan.details.filter((d) => d.includes("journal_entries") && !d.includes(index))) {
        expect(detail).toMatch(/USING INTEGER PRIMARY KEY/);
      }
    }
  });

  it("a cursor narrows the walk on the index itself rather than filtering after it", () => {
    const { details } = planDetails(readFilters({ status: "active", cursor: CURSOR }), BRANCH);
    // SQLite prints the row-value bound as its leading column; the walk still
    // honours ties on `at` (store.test.ts, "entries written in the same millisecond").
    expect(details.join("\n")).toMatch(/idx_journal_entries_root_status \(root_key=\? AND status=\? AND at<\?\)/);
  });

  it("the file rows of a page are read by primary key, sorting only the page's own rows", () => {
    const rows = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT entry_id, path FROM journal_files
          WHERE entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id, rowid`,
      )
      .all("[1,2,3]") as Array<{ detail: string }>;
    const plan = rows.map((row) => row.detail);
    expect(plan).toContain("SEARCH journal_files USING COVERING INDEX sqlite_autoindex_journal_files_1 (entry_id=?)");
    expect(plan.some((detail) => detail.startsWith("SCAN journal_files"))).toBe(false);
  });

  it("the prune walks one range of the time index and deletes by primary key, with no probe per row", () => {
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${JOURNAL_PRUNE_DELETE_SQL}`).all(2_000, 999, 100) as Array<{
      detail: string;
    }>;
    const plan = rows.map((row) => row.detail).join("\n");
    expect(plan).toMatch(/SEARCH journal_entries USING COVERING INDEX idx_journal_entries_at \(at<\?\)/);
    expect(plan).toMatch(/SEARCH journal_entries USING INTEGER PRIMARY KEY/);
    expect(plan).not.toMatch(/idx_journal_entries_session|TEMP B-TREE|SCAN journal_entries/);
  });
});
