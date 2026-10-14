// Verifies the SQL-side derived-state classification in listJobsView matches
// the JS reference classifier (jobInView) byte-for-byte, and that the new
// active-order ordering + LIMIT/OFFSET paging behave correctly. The two
// implementations must not drift: the JS helpers are the oracle, the SQL is
// what ships.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, linkEntity } from "player-one/plugin-sdk/projects";
import { clearJobs, getJob, listJobs, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { jobInView, listJobsView } from "../../runtime/src/jobs/store/job-views.js";
import type { JobView } from "../../runtime/src/jobs/store/job-views.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

const VIEWS: JobView[] = [
  "all", "active", "working", "needs_input", "paused",
  "completed", "failed", "cancelled", "archived",
];

const FRESH = new Date(Date.now() - 60_000).toISOString();        // 1 min ago → within window
const STALE = new Date(Date.now() - 30 * 60_000).toISOString();   // 30 min ago → outside window

let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "player-one-jobs-view-sql-"));
  setDbPathForTests(join(dir, "orchestration.db"));
  await clearJobs();
  await seedAllStates();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("listJobsView SQL classification", () => {
  it("json_extract (JSON1) is available on this SQLite build", () => {
    const row = getDb().prepare(`SELECT json_extract('{"a":1}', '$.a') AS v`).get() as { v: number };
    expect(row.v).toBe(1);
  });

  it("SQL view membership + counts match the JS jobInView oracle for every view", async () => {
    const all = await listJobs();
    const now = Date.now();

    for (const view of VIEWS) {
      const expected = all.filter((j) => jobInView(j, view, now)).map((j) => j.id).sort();
      const res = await listJobsView({ view, limit: 1000 });
      const got = res.jobs.map((j) => j.id).sort();

      expect(got, `members for view "${view}"`).toEqual(expected);
      expect(res.total, `total for view "${view}"`).toBe(expected.length);
      expect(res.counts[view], `counts.${view}`).toBe(expected.length);
    }
  });

  it("buckets are disjoint: terminal tabs exclude needs_input, and active = needs_input + working", async () => {
    const { counts } = await listJobsView({ view: "all", limit: 1000 });
    // active roll-up = needs_input + working (mirrors jobInView's 'active' case).
    expect(counts.active).toBe(counts.needs_input + counts.working);
    // every job lands in exactly one terminal-or-live bucket.
    expect(counts.needs_input + counts.working + counts.paused + counts.completed
      + counts.failed + counts.cancelled + counts.archived).toBe(counts.all);
  });

  it("orders active-first, then createdAt DESC (active-order)", async () => {
    const all = await listJobs();
    const now = Date.now();
    const activeIds = new Set(all.filter((j) => jobInView(j, "active", now)).map((j) => j.id));

    const { jobs } = await listJobsView({ view: "all", limit: 1000 });
    for (let i = 1; i < jobs.length; i++) {
      const prev = jobs[i - 1];
      const cur = jobs[i];
      const prevRank = activeIds.has(prev.id) ? 0 : 1;
      const curRank = activeIds.has(cur.id) ? 0 : 1;
      expect(prevRank, `active-first at index ${i}`).toBeLessThanOrEqual(curRank);
      if (prevRank === curRank) {
        expect(prev.createdAt >= cur.createdAt, `createdAt DESC at index ${i}`).toBe(true);
      }
    }
  });

  it("pages stably with limit/offset and the page total stays the view total", async () => {
    const full = (await listJobsView({ view: "all", limit: 1000 })).jobs.map((j) => j.id);
    const pageSize = 3;
    const collected: string[] = [];
    for (let offset = 0; offset < full.length; offset += pageSize) {
      const page = await listJobsView({ view: "all", limit: pageSize, offset });
      expect(page.total).toBe(full.length);
      expect(page.jobs.length).toBeLessThanOrEqual(pageSize);
      collected.push(...page.jobs.map((j) => j.id));
    }
    expect(collected).toEqual(full); // same order, no gaps, no dupes
  });

  it("applies project and search scope to every view, page total, and count bucket", async () => {
    const project = createProject({ name: "Scoped jobs" });
    const all = await listJobs();
    const scopedIds = new Set(all.filter((_, index) => index % 2 === 0).map((item) => item.id));
    for (const id of scopedIds) linkEntity("job", id, project.id);
    const now = Date.now();

    for (const view of VIEWS) {
      const expected = all
        .filter((item) => scopedIds.has(item.id) && jobInView(item, view, now))
        .map((item) => item.id)
        .sort();
      const result = await listJobsView({ projectId: project.id, view, limit: 1000 });
      expect(result.jobs.map((item) => item.id).sort(), `project members for ${view}`).toEqual(expected);
      expect(result.total, `project total for ${view}`).toBe(expected.length);
      expect(result.counts[view], `project counts.${view}`).toBe(expected.length);
    }

    const searched = await listJobsView({
      projectId: project.id,
      view: "all",
      search: "working-fresh",
      limit: 1000,
    });
    const shouldMatch = scopedIds.has("working-fresh");
    expect(searched.jobs.map((item) => item.id)).toEqual(shouldMatch ? ["working-fresh"] : []);
    expect(searched.total).toBe(shouldMatch ? 1 : 0);
    expect(searched.counts.all).toBe(shouldMatch ? 1 : 0);
  });

  it("freshness is read-time: a working job flips to paused once its updatedAt goes stale", async () => {
    const idsIn = async (view: JobView) =>
      (await listJobsView({ view, limit: 1000 })).jobs.map((j) => j.id);

    expect(await idsIn("working")).toContain("working-fresh");
    expect(await idsIn("paused")).not.toContain("working-fresh");

    // Age the job past the 15-minute window (no other change).
    const job = await getJob("working-fresh");
    expect(job).not.toBeNull();
    job!.updatedAt = STALE;
    await saveJob(job!);

    expect(await idsIn("working")).not.toContain("working-fresh");
    expect(await idsIn("paused")).toContain("working-fresh");
  });
});

// ---------------------------------------------------------------------------
// Fixtures: one job per derived state, spanning every jobInView branch.
// createdAt is distinct + increasing so active-order's createdAt DESC is
// observable; updatedAt is fresh/stale only where the freshness window matters.
// ---------------------------------------------------------------------------

async function seedAllStates(): Promise<void> {
  let seq = 0;
  const createdAt = () => new Date(Date.UTC(2026, 0, 1, 0, seq++, 0)).toISOString();

  // active + fresh + open run → working
  await put(job("working-fresh", { status: "active", updatedAt: FRESH, createdAt: createdAt() }), { run: "active" });
  // active + open run but stale → paused (only the freshness check fails)
  await put(job("paused-stale", { status: "active", updatedAt: STALE, createdAt: createdAt() }), { run: "active" });
  // active + fresh but no open run → paused
  await put(job("paused-norun", { status: "active", updatedAt: FRESH, createdAt: createdAt() }));
  // active + pendingReview → needs_input
  await put(job("needs-pending", {
    status: "active", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: {
      pendingReview: { summary: "Approve plan?", questions: ["Approve plan?"], requestedAt: FRESH },
    },
  }));
  // completed but needsOperatorAt → needs_input (authoritative across status)
  await put(job("needs-operator-completed", {
    status: "completed", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: { needsOperatorAt: FRESH, needsOperatorReason: "Dirty terminal job." },
  }));
  // active + bailedOutAt → needs_input
  await put(job("needs-bailed", {
    status: "active", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: { bailedOutAt: FRESH },
  }));
  // active + needsResume (+ open run, fresh) → paused (resume blocks "running", not needs_input)
  await put(job("recovering", {
    status: "active", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: { needsResume: true },
  }), { run: "active" });
  // completed, clean → completed
  await put(job("completed-clean", { status: "completed", updatedAt: FRESH, createdAt: createdAt() }));
  // completed with a failed task → failed
  await put(job("completed-failed", { status: "completed", updatedAt: FRESH, createdAt: createdAt() }), { task: "failed" });
  // cancelled → cancelled
  await put(job("cancelled", { status: "cancelled", updatedAt: FRESH, createdAt: createdAt() }));
  // archived even with a stale pendingReview → archived only (needs_input excludes archived)
  await put(job("archived-with-pending", {
    status: "archived", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: {
      pendingReview: { summary: "stranded", questions: ["stranded"], requestedAt: STALE },
    },
  }));
  // completed with an unanswered pendingReview → needs_input (stranded question)
  await put(job("completed-pending", {
    status: "completed", updatedAt: FRESH, createdAt: createdAt(),
    orchestrator: {
      pendingReview: { summary: "Need a decision", questions: ["Need a decision"], requestedAt: FRESH },
    },
  }));
}

async function put(j: Job, seed?: { run?: Run["status"]; task?: Task["status"] }): Promise<void> {
  await saveJob(j);
  if (seed?.run) await saveRuns(j.id, [run(j.id, seed.run)]);
  if (seed?.task) await saveTasks(j.id, [task(j.id, seed.task)]);
}

function job(id: string, overrides: Partial<Job>): Job {
  const now = new Date().toISOString();
  return {
    id,
    title: id,
    description: `${id} description`,
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    ...overrides,
  };
}

function run(jobId: string, status: Run["status"]): Run {
  return {
    id: `${jobId}-run`,
    jobId,
    instruction: "run",
    createdAt: new Date().toISOString(),
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
  };
}

function task(jobId: string, status: Task["status"]): Task {
  return {
    id: `${jobId}-task`,
    jobId,
    runId: `${jobId}-run`,
    title: "task",
    description: "task",
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
  };
}
