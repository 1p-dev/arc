// The JOBS half of the orchestration store.
//
// Everything here runs against a real SQLite store on a temp path, because the
// interesting behaviour IS the SQL: the
// insert-only `runs` column on the job upsert, the two delete paths' sweep of
// the worker ledger, the workspace settle's four outcomes, the derived counts
// and the read-time job/session lookup.
//
// Not repeated here: the atomic task primitives (platform-tests/unit/task-store-atomic)
// and the SQL-vs-JS view oracle (platform-tests/unit/jobs-view-sql).

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { readJobOriginForSession, readJobScheduledJobsForSession } from "./job-origin.js";
import {
  readJobOwnerAuthorityWithheld,
  readJobOwnerAuthorityWithheldForSessionIfStoreOpen,
  readJobOwnerAuthorityWithheldIfStoreOpen,
} from "./job-owner-authority.js";
import {
  clearJobs,
  countActiveRuns,
  deleteJob,
  deleteRun,
  getJob,
  getJobIdForSession,
  listJobs,
  listJobsPaged,
  persistJobRecord,
  saveJob,
  toJobSummary,
  updatePlanTimestampForWorkspace,
  upsertJobTeamMember,
} from "./jobs.js";
import { insertRun } from "./runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, mkTask, T0 } from "./store-test-support.js";
import { insertTask } from "./tasks.js";

let tmpDir: string;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  tmpDir = makeTempStoreDir("jobs-store-jobs");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  dropTempStore(tmpDir);
});

function types(): string[] {
  return seen.map((e) => e.type);
}

describe("row shape: what comes back out of the jobs table", () => {
  it("round-trips every column, and blank optional text reads as undefined", async () => {
    await saveJob(
      mkJob("j1", {
        slug: "",
        shortDescription: "",
        createdByAgent: "maker",
        createdBySession: "agent:maker:1",
        operatorSession: "agent:op:2",
        plan: "the plan",
        planUpdatedAt: "2026-08-02T00:00:00.000Z",
        workspaces: [{ provider: "local", uri: "/w", path: "jobs/x" }],
        runs: ["r1"],
        orchestrator: { needsResume: true, needsResumeReason: "why" },
      }),
    );

    const job = await getJob("j1");
    expect(job).not.toBeNull();
    expect(job!.slug).toBeUndefined();
    expect(job!.shortDescription).toBeUndefined();
    expect(job!.createdByAgent).toBe("maker");
    expect(job!.createdBySession).toBe("agent:maker:1");
    expect(job!.operatorSession).toBe("agent:op:2");
    expect(job!.plan).toBe("the plan");
    expect(job!.planUpdatedAt).toBe("2026-08-02T00:00:00.000Z");
    expect(job!.workspaces).toEqual([{ provider: "local", uri: "/w", path: "jobs/x" }]);
    expect(job!.runs).toEqual(["r1"]);
    expect(job!.orchestrator).toEqual({ needsResume: true, needsResumeReason: "why" });
  });

  it("getJob answers null for an unknown id and carries no derived counts", async () => {
    await saveJob(mkJob("j1"));
    expect(await getJob("nope")).toBeNull();
    const job = await getJob("j1");
    expect(job!.counts).toBeUndefined();
    expect(job!.agents).toBeUndefined();
  });

  it("normalises a half-written team so every consumer can read members and config", async () => {
    // The 2026-05-30 shape observed on mai: a team with only a coordinator.
    // Any `job.team.members.some(...)` on it threw out of before_prompt_build,
    // and Player One then silently fell back to its native base prompt.
    await saveJob(mkJob("j1"));
    getOrchestrationDb()
      .prepare("UPDATE jobs SET team = ? WHERE id = ?")
      .run(JSON.stringify({ coordinator: { agentId: "c", role: "coordinator", mode: "normal" } }), "j1");

    const job = await getJob("j1");
    expect(job!.team.members).toEqual([]);
    expect(job!.team.config).toEqual({ planApproval: false });
    expect(job!.team.coordinator.agentId).toBe("c");
  });

  it("normalises an absent team to a whole one rather than throwing", async () => {
    await saveJob(mkJob("j1"));
    getOrchestrationDb().prepare("UPDATE jobs SET team = '' WHERE id = ?").run("j1");

    const job = await getJob("j1");
    expect(job!.team).toEqual({
      coordinator: { agentId: "", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    });
  });
});

describe("listJobs and the derived counts", () => {
  it("orders by updatedAt DESC", async () => {
    await saveJob(mkJob("old", { updatedAt: "2026-08-01T00:00:00.000Z" }));
    await saveJob(mkJob("new", { updatedAt: "2026-08-03T00:00:00.000Z" }));
    await saveJob(mkJob("mid", { updatedAt: "2026-08-02T00:00:00.000Z" }));

    expect((await listJobs()).map((j) => j.id)).toEqual(["new", "mid", "old"]);
  });

  it("attaches task, run and agent counts per job", async () => {
    await saveJob(mkJob("j1"));
    await saveJob(mkJob("j2"));
    await insertTask("j1", mkTask("t1", "j1", { status: "done", assignedTo: "worker-a" }));
    await insertTask("j1", mkTask("t2", "j1", { status: "failed", assignedTo: "worker-b" }));
    await insertTask("j1", mkTask("t3", "j1", { status: "pending" }));
    await insertTask("j2", mkTask("t4", "j2", { status: "done", assignedTo: "worker-a" }));
    await insertRun(mkRun("r1", "j1", { status: "active" }));
    await insertRun(mkRun("r2", "j1", { status: "done" }));
    await insertRun(mkRun("r3", "j1", { status: "failed" }));

    const byId = new Map((await listJobs()).map((j) => [j.id, j]));
    expect(byId.get("j1")!.counts).toEqual({
      tasks: 3,
      tasksDone: 1,
      tasksFailed: 1,
      runs: 3,
      runsActive: 1,
      runsDone: 1,
      runsFailed: 1,
    });
    expect(byId.get("j1")!.agents!.toSorted()).toEqual(["worker-a", "worker-b"]);
    expect(byId.get("j2")!.counts!.tasks).toBe(1);
    expect(byId.get("j2")!.counts!.runs).toBe(0);
  });

  it("leaves the placeholder assignees out of the agent list", async () => {
    await saveJob(mkJob("j1"));
    await insertTask("j1", mkTask("t1", "j1", { assignedTo: "coordinator" }));
    await insertTask("j1", mkTask("t2", "j1", { assignedTo: "unknown" }));
    await insertTask("j1", mkTask("t3", "j1", { assignedTo: "worker-a" }));

    const [job] = await listJobs();
    expect(job.agents).toEqual(["worker-a"]);
  });

  it("counts the active runs of active jobs only -- the header badge", async () => {
    await saveJob(mkJob("live", { status: "active" }));
    await saveJob(mkJob("done", { status: "completed" }));
    await insertRun(mkRun("r1", "live", { status: "active" }));
    await insertRun(mkRun("r2", "live", { status: "done" }));
    await insertRun(mkRun("r3", "done", { status: "active" }));

    expect(countActiveRuns()).toBe(1);
  });

  it("counts zero on an empty store", () => {
    expect(countActiveRuns()).toBe(0);
  });
});

describe("toJobSummary", () => {
  it("drops the two free-text blobs and thins the team and orchestrator", async () => {
    const job = mkJob("j1", {
      description: "a very long description",
      plan: "a very long plan",
      team: {
        coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
        members: [{ agentId: "w", role: "worker", capabilities: ["a", "b"] }],
        config: { planApproval: true },
      },
      orchestrator: {
        needsResume: true,
        needsResumeReason: "r",
        needsResumeSince: "2026-08-02T00:00:00.000Z",
        resumeAttempts: 3,
        pendingReview: { summary: "s", questions: ["q"], requestedAt: "2026-08-02T00:00:00.000Z" },
        bailedOutAt: "2026-08-03T00:00:00.000Z",
      },
    });

    const summary = toJobSummary(job) as Record<string, unknown>;
    expect(summary.description).toBeUndefined();
    expect(summary.plan).toBeUndefined();
    expect(summary.team).toEqual({
      coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
      members: [{ agentId: "w", role: "worker" }],
      config: { planApproval: true },
    });
    expect(summary.orchestrator).toEqual({
      needsResume: true,
      needsResumeReason: "r",
      pendingReview: { summary: "s" },
      bailedOutAt: "2026-08-03T00:00:00.000Z",
      needsOperatorAt: undefined,
      needsOperatorReason: undefined,
    });
    expect(summary.id).toBe("j1");
    expect(summary.status).toBe("active");
  });

  it("leaves the orchestrator absent when the job has none", () => {
    expect(toJobSummary(mkJob("j1")).orchestrator).toBeUndefined();
  });

  it("survives a job whose team members array is missing", () => {
    const job = mkJob("j1");
    (job.team as { members?: unknown }).members = undefined;
    expect(toJobSummary(job).team.members).toEqual([]);
  });
});

describe("listJobsPaged", () => {
  beforeEach(async () => {
    await saveJob(mkJob("a", { title: "Alpha report", updatedAt: "2026-08-05T00:00:00.000Z" }));
    await saveJob(
      mkJob("b", {
        title: "Beta",
        slug: "beta-slug",
        status: "completed",
        updatedAt: "2026-08-04T00:00:00.000Z",
      }),
    );
    await saveJob(
      mkJob("c", {
        title: "Gamma",
        shortDescription: "about alpha things",
        updatedAt: "2026-08-03T00:00:00.000Z",
      }),
    );
    await saveJob(
      mkJob("d", {
        title: "Delta",
        description: "mentions alpha",
        updatedAt: "2026-08-02T00:00:00.000Z",
      }),
    );
  });

  it("defaults to the first twenty, newest first, with the total", async () => {
    const result = await listJobsPaged();
    expect(result.jobs.map((j) => j.id)).toEqual(["a", "b", "c", "d"]);
    expect(result).toMatchObject({ total: 4, offset: 0, limit: 20 });
  });

  it("filters by status", async () => {
    const result = await listJobsPaged({ status: "completed" });
    expect(result.jobs.map((j) => j.id)).toEqual(["b"]);
    expect(result.total).toBe(1);
  });

  it("searches title, slug, shortDescription and description", async () => {
    expect((await listJobsPaged({ search: "alpha" })).jobs.map((j) => j.id).toSorted()).toEqual(["a", "c", "d"]);
    expect((await listJobsPaged({ search: "beta-slug" })).jobs.map((j) => j.id)).toEqual(["b"]);
  });

  it("pages with limit and offset while the total stays the whole match", async () => {
    const page = await listJobsPaged({ limit: 2, offset: 2 });
    expect(page.jobs.map((j) => j.id)).toEqual(["c", "d"]);
    expect(page).toMatchObject({ total: 4, offset: 2, limit: 2 });
  });

  it("returns an empty page rather than every job when a project holds none", async () => {
    const result = await listJobsPaged({ projectId: "project-with-no-jobs" });
    expect(result).toEqual({ jobs: [], total: 0, offset: 0, limit: 20 });
  });

  it("attaches counts to the page", async () => {
    await insertTask("a", mkTask("t1", "a", { status: "done" }));
    const result = await listJobsPaged({ search: "Alpha report" });
    expect(result.jobs[0].counts).toMatchObject({ tasks: 1, tasksDone: 1 });
  });
});

describe("getJobIdForSession", () => {
  it("resolves a coordinator session through the runs table, newest run first", async () => {
    await saveJob(mkJob("j1"));
    await saveJob(mkJob("j2"));
    await insertRun(
      mkRun("r1", "j1", {
        createdAt: "2026-08-01T00:00:00.000Z",
        coordinatorSessionKey: "agent:c:1",
      }),
    );
    await insertRun(
      mkRun("r2", "j2", {
        createdAt: "2026-08-02T00:00:00.000Z",
        coordinatorSessionKey: "agent:c:1",
      }),
    );

    expect(getJobIdForSession("agent:c:1")).toBe("j2");
  });

  it("falls back to the worker ledger when no run claims the key", async () => {
    await saveJob(mkJob("j1"));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("w1", "j1", "r1", "t1", "worker", "agent:w:9", T0, "running");

    expect(getJobIdForSession("agent:w:9")).toBe("j1");
  });

  it("trims the key, and answers null for blank or unknown", async () => {
    await saveJob(mkJob("j1"));
    await insertRun(mkRun("r1", "j1", { coordinatorSessionKey: "agent:c:1" }));

    expect(getJobIdForSession("  agent:c:1  ")).toBe("j1");
    expect(getJobIdForSession("   ")).toBeNull();
    expect(getJobIdForSession("")).toBeNull();
    expect(getJobIdForSession("agent:nobody:0")).toBeNull();
  });
});

describe("the job write path", () => {
  it("saveJob publishes job.updated; persistJobRecord stays silent for a transactional caller", async () => {
    persistJobRecord(mkJob("j1"));
    expect(types()).toEqual([]);
    expect(await getJob("j1")).not.toBeNull();

    await saveJob(mkJob("j2"));
    expect(types()).toEqual(["job.updated"]);
    expect(seen[0].entityId).toBe("j2");
  });

  it("upserts every column except runs, which stays insert-only", async () => {
    // A full save from an older Job snapshot must not erase a run appended by
    // the narrow appendJobRunId/deleteRun operations in the meantime.
    persistJobRecord(mkJob("j1", { runs: ["r1"], title: "first" }));
    persistJobRecord(mkJob("j1", { runs: [], title: "second", status: "completed" }));

    const job = await getJob("j1");
    expect(job!.runs).toEqual(["r1"]);
    expect(job!.title).toBe("second");
    expect(job!.status).toBe("completed");
  });
});

describe("upsertJobTeamMember", () => {
  it("adds a member without rewriting the rest of the job, and reports that it added one", async () => {
    await saveJob(mkJob("j1", { title: "keep me" }));
    seen.length = 0;

    const added = upsertJobTeamMember("j1", { agentId: "w1", role: "worker" }, "2026-08-09T00:00:00.000Z");

    expect(added).toBe(true);
    const job = await getJob("j1");
    expect(job!.team.members).toEqual([{ agentId: "w1", role: "worker" }]);
    expect(job!.title).toBe("keep me");
    expect(job!.updatedAt).toBe("2026-08-09T00:00:00.000Z");
    expect(types()).toEqual(["job.updated"]);
  });

  it("is idempotent per agent id and says it added nothing the second time", async () => {
    await saveJob(mkJob("j1"));
    upsertJobTeamMember("j1", { agentId: "w1", role: "worker" });
    const added = upsertJobTeamMember("j1", { agentId: "w1", role: "reviewer" });

    expect(added).toBe(false);
    expect((await getJob("j1"))!.team.members).toEqual([{ agentId: "w1", role: "worker" }]);
  });

  it("keeps both members when two are added in sequence", async () => {
    await saveJob(mkJob("j1"));
    upsertJobTeamMember("j1", { agentId: "w1", role: "worker" });
    upsertJobTeamMember("j1", { agentId: "w2", role: "worker" });

    expect((await getJob("j1"))!.team.members.map((m) => m.agentId)).toEqual(["w1", "w2"]);
  });

  it("refuses an unknown job, rolls back, and publishes nothing", () => {
    expect(() => upsertJobTeamMember("nope", { agentId: "w1", role: "worker" })).toThrow(/not found/);
    expect(types()).toEqual([]);
  });
});

describe("updatePlanTimestampForWorkspace", () => {
  it("stamps only the active job whose first workspace matches both uri and basePath", async () => {
    await saveJob(mkJob("match", { workspaces: [{ provider: "local", uri: "/w", path: "jobs/a" }] }));
    await saveJob(mkJob("other-path", { workspaces: [{ provider: "local", uri: "/w", path: "jobs/b" }] }));
    await saveJob(mkJob("other-uri", { workspaces: [{ provider: "local", uri: "/x", path: "jobs/a" }] }));
    await saveJob(
      mkJob("done", {
        status: "completed",
        workspaces: [{ provider: "local", uri: "/w", path: "jobs/a" }],
      }),
    );
    seen.length = 0;

    await updatePlanTimestampForWorkspace("/w", "jobs/a");

    expect((await getJob("match"))!.planUpdatedAt).toBeTruthy();
    expect((await getJob("other-path"))!.planUpdatedAt).toBeUndefined();
    expect((await getJob("other-uri"))!.planUpdatedAt).toBeUndefined();
    expect((await getJob("done"))!.planUpdatedAt).toBeUndefined();
    expect(types()).toEqual(["job.updated"]);
  });

  it("treats an absent path as the workspace root", async () => {
    await saveJob(mkJob("root", { workspaces: [{ provider: "local", uri: "/w" }] }));
    await updatePlanTimestampForWorkspace("/w", "");
    expect((await getJob("root"))!.planUpdatedAt).toBeTruthy();
  });

  it("only ever looks at the FIRST workspace", async () => {
    await saveJob(
      mkJob("second-only", {
        workspaces: [
          { provider: "local", uri: "/other", path: "jobs/z" },
          { provider: "local", uri: "/w", path: "jobs/a" },
        ],
      }),
    );
    await updatePlanTimestampForWorkspace("/w", "jobs/a");
    expect((await getJob("second-only"))!.planUpdatedAt).toBeUndefined();
  });

  it("is a no-op, event included, when nothing matches", async () => {
    await saveJob(mkJob("j1", { workspaces: [{ provider: "local", uri: "/w", path: "jobs/a" }] }));
    seen.length = 0;
    await updatePlanTimestampForWorkspace("/nowhere", "jobs/a");
    expect(types()).toEqual([]);
  });
});

describe("clearJobs", () => {
  it("empties every owned table and reports what it removed", async () => {
    await saveJob(mkJob("j1"));
    await insertRun(mkRun("r1", "j1"));
    await insertTask("j1", mkTask("t1", "j1"));
    const db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO messages (id, jobId, fromAgentId, inputNeeded, body, sentAt, readBy)
       VALUES (?, ?, ?, 0, ?, ?, '[]')`,
    ).run("m1", "j1", "coord", "hi", T0);
    db.prepare(`INSERT INTO activities (id, jobId, taskId, kind, agent, timestamp) VALUES (?, ?, ?, ?, ?, ?)`).run(
      "a1",
      "j1",
      "t1",
      "log",
      "coord",
      T0,
    );

    const result = await clearJobs();

    expect(result).toEqual({ jobs: 1, runs: 1, tasks: 1, messages: 1, activities: 1 });
    expect(await listJobs()).toEqual([]);
  });

  it("reports zeros on an empty store", async () => {
    expect(await clearJobs()).toEqual({ jobs: 0, runs: 0, tasks: 0, messages: 0, activities: 0 });
  });
});

describe("deleteJob", () => {
  async function seedJob(id: string, workspaces: Array<Record<string, unknown>> = []): Promise<void> {
    await saveJob(mkJob(id, { workspaces: workspaces as never }));
    await insertRun(mkRun(`${id}-r1`, id));
    await insertTask(id, mkTask(`${id}-t1`, id));
    const db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO messages (id, jobId, fromAgentId, inputNeeded, body, sentAt, readBy)
       VALUES (?, ?, ?, 0, ?, ?, '[]')`,
    ).run(`${id}-m1`, id, "coord", "hi", T0);
    db.prepare(`INSERT INTO activities (id, jobId, taskId, kind, agent, timestamp) VALUES (?, ?, ?, ?, ?, ?)`).run(
      `${id}-a1`,
      id,
      `${id}-t1`,
      "log",
      "coord",
      T0,
    );
    db.prepare(
      `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`${id}-w1`, id, `${id}-r1`, `${id}-t1`, "worker", `agent:w:${id}`, T0, "done");
  }

  function counts(id: string): Record<string, number> {
    const db = getOrchestrationDb();
    const one = (sql: string): number => (db.prepare(sql).get(id) as { c: number } | undefined)?.c ?? 0;
    return {
      jobs: one("SELECT COUNT(*) AS c FROM jobs WHERE id = ?"),
      runs: one("SELECT COUNT(*) AS c FROM runs WHERE jobId = ?"),
      tasks: one("SELECT COUNT(*) AS c FROM tasks WHERE jobId = ?"),
      messages: one("SELECT COUNT(*) AS c FROM messages WHERE jobId = ?"),
      activities: one("SELECT COUNT(*) AS c FROM activities WHERE jobId = ?"),
      workers: one("SELECT COUNT(*) AS c FROM job_worker_runs WHERE jobId = ?"),
    };
  }

  it("takes the whole job with it, worker ledger included (#635)", async () => {
    await seedJob("j1");
    await seedJob("j2");
    seen.length = 0;

    const result = await deleteJob("j1");

    expect(result.deleted).toBe(true);
    expect(counts("j1")).toEqual({
      jobs: 0,
      runs: 0,
      tasks: 0,
      messages: 0,
      activities: 0,
      workers: 0,
    });
    expect(counts("j2")).toEqual({
      jobs: 1,
      runs: 1,
      tasks: 1,
      messages: 1,
      activities: 1,
      workers: 1,
    });
    expect(types()).toEqual(["job.deleted"]);
  });

  it("reports deleted:false and publishes nothing for an unknown job", async () => {
    const result = await deleteJob("nope");
    expect(result).toEqual({ deleted: false });
    expect(types()).toEqual([]);
  });

  it("removes an EMPTY job directory and says so (#636/#642)", async () => {
    const uri = nodePath.join(tmpDir, "ws");
    const dir = nodePath.join(uri, "jobs", "empty");
    nodeFs.mkdirSync(dir, { recursive: true });
    await seedJob("j1", [{ provider: "local", uri, path: nodePath.join("jobs", "empty") }]);

    const result = await deleteJob("j1");

    expect(result.workspaces).toEqual([{ path: dir, state: "removed" }]);
    expect(nodeFs.existsSync(dir)).toBe(false);
  });

  it("keeps a directory that holds work, and names it", async () => {
    const uri = nodePath.join(tmpDir, "ws");
    const dir = nodePath.join(uri, "jobs", "full");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "output.md"), "the worker's only copy");
    await seedJob("j1", [{ provider: "local", uri, path: nodePath.join("jobs", "full") }]);

    const result = await deleteJob("j1");

    expect(result.workspaces).toEqual([{ path: dir, state: "kept", reason: "not empty" }]);
    expect(nodeFs.existsSync(nodePath.join(dir, "output.md"))).toBe(true);
  });

  it("reports a directory that was never there as absent", async () => {
    const uri = nodePath.join(tmpDir, "ws");
    await seedJob("j1", [{ provider: "local", uri, path: "jobs/gone" }]);

    const result = await deleteJob("j1");

    expect(result.workspaces).toEqual([{ path: nodePath.join(uri, "jobs", "gone"), state: "absent" }]);
  });

  it("ignores a non-local workspace and one with no path", async () => {
    await seedJob("j1", [
      { provider: "gdrive", uri: "gdrive://x", path: "jobs/a" },
      { provider: "local", uri: nodePath.join(tmpDir, "ws") },
    ]);

    const result = await deleteJob("j1");

    expect(result.deleted).toBe(true);
    expect(result.workspaces).toBeUndefined();
  });

  it("still reports the delete when the workspace row is unreadable JSON", async () => {
    await seedJob("j1");
    getOrchestrationDb().prepare("UPDATE jobs SET workspaces = 'not json' WHERE id = ?").run("j1");

    expect(await deleteJob("j1")).toEqual({ deleted: true });
  });
});

describe("deleteRun", () => {
  beforeEach(async () => {
    await saveJob(mkJob("j1", { runs: ["r1", "r2"] }));
    await insertRun(mkRun("r1", "j1"));
    await insertRun(mkRun("r2", "j1"));
    await insertTask("j1", mkTask("t1", "j1", { runId: "r1" }));
    await insertTask("j1", mkTask("t2", "j1", { runId: "r2" }));
    const db = getOrchestrationDb();
    db.prepare(`INSERT INTO activities (id, jobId, taskId, kind, agent, timestamp) VALUES (?, ?, ?, ?, ?, ?)`).run(
      "a1",
      "j1",
      "t1",
      "log",
      "coord",
      T0,
    );
    db.prepare(`INSERT INTO activities (id, jobId, taskId, kind, agent, timestamp) VALUES (?, ?, ?, ?, ?, ?)`).run(
      "a2",
      "j1",
      "t2",
      "log",
      "coord",
      T0,
    );
    for (const [id, runId] of [
      ["w1", "r1"],
      ["w2", "r2"],
    ] as const) {
      db.prepare(
        `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, "j1", runId, "t1", "worker", `agent:w:${id}`, T0, "done");
    }
    seen.length = 0;
  });

  it("takes the run's tasks, activities and ledger rows, and leaves the siblings", async () => {
    const result = await deleteRun("j1", "r1");

    expect(result).toEqual({ deleted: true });
    const db = getOrchestrationDb();
    expect(db.prepare("SELECT id FROM runs WHERE jobId = 'j1'").all()).toEqual([{ id: "r2" }]);
    expect(db.prepare("SELECT id FROM tasks WHERE jobId = 'j1'").all()).toEqual([{ id: "t2" }]);
    expect(db.prepare("SELECT id FROM activities WHERE jobId = 'j1'").all()).toEqual([{ id: "a2" }]);
    expect(db.prepare("SELECT id FROM job_worker_runs WHERE jobId = 'j1'").all()).toEqual([{ id: "w2" }]);
  });

  it("drops the run id from the job's denormalised runs array and bumps updatedAt", async () => {
    await deleteRun("j1", "r1");

    const job = await getJob("j1");
    expect(job!.runs).toEqual(["r2"]);
    expect(job!.updatedAt).not.toBe(T0);
  });

  it("publishes runs, tasks and job updates on a real delete", async () => {
    await deleteRun("j1", "r1");
    expect(types()).toEqual(["runs.updated", "tasks.updated", "job.updated"]);
  });

  it("publishes nothing and reports deleted:false for an unknown run", async () => {
    const result = await deleteRun("j1", "nope");
    expect(result).toEqual({ deleted: false });
    expect(types()).toEqual([]);
    expect((await getJob("j1"))!.runs).toEqual(["r1", "r2"]);
  });
});

/**
 * A job keeps the origin of the turn that created it for good, and its
 * coordinator and workers are judged by it when it is outside, whoever runs
 * the job later (`sessions/message-origin.ts`).
 */
describe("a job's origin", () => {
  it("is saved, survives a later save that does not name it, and is read for the job's sessions", async () => {
    await saveJob(mkJob("j1", { origin: "contact" }));
    await insertRun(mkRun("r1", "j1", { coordinatorSessionKey: "agent:coord:subagent:job-j1-r1" }));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("w1", "j1", "r1", "t1", "worker", "agent:worker:subagent:job-j1-r1-w", T0, "running");

    // A later full save from a snapshot without the field does not clear it,
    // and one naming another origin does not change it.
    await saveJob(mkJob("j1", { title: "Renamed" }));
    await saveJob(mkJob("j1", { origin: "operator" }));
    expect((await getJob("j1"))?.origin).toBe("contact");

    expect(readJobOriginForSession("agent:coord:subagent:job-j1-r1")).toBe("contact");
    expect(readJobOriginForSession("agent:worker:subagent:job-j1-r1-w")).toBe("contact");
  });

  it("reads a device denial an older build wrote as the outside origin it stood for", async () => {
    await saveJob(mkJob("j3", { operatorDeviceDenial: "hosted-chat" }));
    await insertRun(mkRun("r3", "j3", { coordinatorSessionKey: "agent:coord:subagent:job-j3-r3" }));
    expect(readJobOriginForSession("agent:coord:subagent:job-j3-r3")).toBe("remote");
  });

  it("is absent for a job with none and for a session no job owns", async () => {
    await saveJob(mkJob("j2"));
    await insertRun(mkRun("r2", "j2", { coordinatorSessionKey: "agent:coord:subagent:job-j2-r2" }));
    expect(readJobOriginForSession("agent:coord:subagent:job-j2-r2")).toBeUndefined();
    expect(readJobOriginForSession("agent:main:subagent:nobody")).toBeUndefined();
  });
});

/**
 * A job a scheduled turn created keeps that turn's scheduled jobs for good, and
 * every later turn of its coordinator and workers carries them, whoever runs the
 * job later (`jobs/store/job-origin.ts`; the review of lane G, the
 * orchestrator's follow-up: a coordinator the runtime re-ran had lost them).
 */
describe("the scheduled jobs a job was created in", () => {
  it("are saved, survive a later save that does not name them, and are read for the job's sessions", async () => {
    await saveJob(mkJob("j4", { origin: "operator", scheduledJobs: ["job-w"] }));
    await insertRun(mkRun("r4", "j4", { coordinatorSessionKey: "agent:coord:subagent:job-j4-r4" }));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("w4", "j4", "r4", "t4", "worker", "agent:worker:subagent:job-j4-r4-w", T0, "running");

    // Hostile: a later save from a snapshot without them, or one naming none or other jobs, sheds nothing.
    await saveJob(mkJob("j4", { title: "Renamed" }));
    await saveJob(mkJob("j4", { scheduledJobs: [] }));
    await saveJob(mkJob("j4", { scheduledJobs: ["job-other"] }));
    expect((await getJob("j4"))?.scheduledJobs).toEqual(["job-w"]);

    expect(readJobScheduledJobsForSession("agent:coord:subagent:job-j4-r4")).toEqual({ scheduledJobs: ["job-w"] });
    expect(readJobScheduledJobsForSession("agent:worker:subagent:job-j4-r4-w")).toEqual({ scheduledJobs: ["job-w"] });
  });

  // A one-shot timer the creating turn descends from is gone once it fires; its maker stamp is kept with its id.
  it("keep each job's maker stamp with its id, and a later save never adds or changes one", async () => {
    const stamped = { "job-w": { makerSessionKey: "agent:main:main", timer: true as const } };
    await saveJob(mkJob("j7", { origin: "operator", scheduledJobs: ["job-w"], scheduledJobMakers: stamped }));
    await insertRun(mkRun("r7", "j7", { coordinatorSessionKey: "agent:coord:subagent:job-j7-r7" }));
    await saveJob(
      mkJob("j7", { scheduledJobs: ["job-w"], scheduledJobMakers: { "job-w": { writtenBy: "operator" } } }),
    );
    expect((await getJob("j7"))?.scheduledJobMakers).toEqual(stamped);
    expect(readJobScheduledJobsForSession("agent:coord:subagent:job-j7-r7")).toEqual({
      scheduledJobs: ["job-w"],
      scheduledJobMakers: stamped,
    });

    // Hostile: a row whose jobs an older build wrote, with no stamps, takes none from a later save.
    await saveJob(mkJob("j8", { origin: "operator", scheduledJobs: ["job-w"] }));
    await saveJob(
      mkJob("j8", { scheduledJobs: ["job-w"], scheduledJobMakers: { "job-w": { writtenBy: "operator" } } }),
    );
    expect((await getJob("j8"))?.scheduledJobMakers).toBeUndefined();
  });

  it("are absent for a job with none and for a session no job owns", async () => {
    await saveJob(mkJob("j5"));
    await insertRun(mkRun("r5", "j5", { coordinatorSessionKey: "agent:coord:subagent:job-j5-r5" }));
    expect(readJobScheduledJobsForSession("agent:coord:subagent:job-j5-r5")).toEqual({});
    expect((await getJob("j5"))?.scheduledJobs).toBeUndefined();
    expect(readJobScheduledJobsForSession("agent:main:subagent:nobody")).toEqual({});
  });

  // Hostile: a stored list that will not parse is not read as none.
  it("throw for a stored list that will not parse, so the turn reading them is refused", async () => {
    await saveJob(mkJob("j6"));
    await insertRun(mkRun("r6", "j6", { coordinatorSessionKey: "agent:coord:subagent:job-j6-r6" }));
    getOrchestrationDb().prepare("UPDATE jobs SET scheduledJobs = ? WHERE id = ?").run("[not json", "j6");
    expect(() => readJobScheduledJobsForSession("agent:coord:subagent:job-j6-r6")).toThrow();
  });
});

describe("a job's withheld owner authority", () => {
  it("is saved once, survives later saves without it, and is read by job id and job sessions", async () => {
    await saveJob(mkJob("j-withheld", { origin: "operator", ownerAuthorityWithheld: true }));
    await insertRun(mkRun("r-w", "j-withheld", { coordinatorSessionKey: "agent:coord:subagent:job-j-withheld-r" }));
    getOrchestrationDb()
      .prepare(
        `INSERT INTO job_worker_runs (id, jobId, runId, taskId, agentId, workerSessionKey, spawnedAt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("ww1", "j-withheld", "r-w", "tw1", "worker", "agent:worker:subagent:job-j-withheld-w", T0, "running");

    // A later save from a snapshot that does not carry the flag never clears it.
    await saveJob(mkJob("j-withheld", { title: "Renamed", origin: "operator" }));
    expect((await getJob("j-withheld"))?.ownerAuthorityWithheld).toBe(true);
    expect(readJobOwnerAuthorityWithheld("j-withheld")).toBe(true);
    expect(readJobOwnerAuthorityWithheldIfStoreOpen("j-withheld")).toBe(true);
    expect(readJobOwnerAuthorityWithheldForSessionIfStoreOpen("agent:coord:subagent:job-j-withheld-r")).toBe(true);
    expect(readJobOwnerAuthorityWithheldForSessionIfStoreOpen("agent:worker:subagent:job-j-withheld-w")).toBe(true);
  });

  it("is absent and reads false for ordinary jobs and unowned sessions", async () => {
    await saveJob(mkJob("j-plain", { origin: "operator" }));
    await insertRun(mkRun("r-p", "j-plain", { coordinatorSessionKey: "agent:coord:subagent:job-j-plain-r" }));
    expect((await getJob("j-plain"))?.ownerAuthorityWithheld).toBeUndefined();
    expect(readJobOwnerAuthorityWithheld("j-plain")).toBe(false);
    expect(readJobOwnerAuthorityWithheldIfStoreOpen("j-plain")).toBe(false);
    expect(readJobOwnerAuthorityWithheldForSessionIfStoreOpen("agent:coord:subagent:job-j-plain-r")).toBe(false);
    expect(readJobOwnerAuthorityWithheldForSessionIfStoreOpen("agent:main:subagent:nobody")).toBe(false);
  });
});
