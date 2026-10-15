import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * The four job/run tools that had no test at all:
 * `job_list`, `run_create`, `run_start` and `job_workspace_repair`.
 *
 * `run_create` and `run_start` are the two halves of getting work moving, and
 * the dependency rules between them are the substance: a planned run may
 * declare `dependsOn`, and starting it is refused until every one of those runs
 * is `done`. `run_start` does its validate-and-mutate under the per-job lock,
 * because it reads the run set, checks dependencies and then writes -- the
 * read-modify-write shape the mutex exists for.
 *
 * `job_workspace_repair` is the one that touches disk: it re-links a job's
 * workspaces when the DB row has gone but the directory is still there, and it
 * must refuse -- not repair -- when the directory is missing, which is the
 * difference between fixing a broken link and inventing one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The flow-build registry lives in its own store; run_complete only asks it
// whether a build id is accepted.
const flowBuildMocks = vi.hoisted(() => ({ getFlowBuild: vi.fn((_id: string) => null as null | { status: string }) }));
vi.mock("../../../flowdown/builds/registry.js", () => ({ getFlowBuild: flowBuildMocks.getFlowBuild }));
import { getJob } from "../../../jobs/store/jobs.js";
import { listRuns } from "../../../jobs/store/runs.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../player-one-db/orchestration-store.js";
import { createJobListTool } from "./job-list.js";
import { createJobWorkspaceRepairTool } from "./job-workspace-repair.js";
import { createRunCompleteTool } from "./run-complete.js";
import { createRunCreateTool } from "./run-create.js";
import { createRunStartTool } from "./run-start.js";

const JOB = "job-run-tools";

function body(result: unknown, index = 0): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[index].text;
  return JSON.parse(text) as Record<string, unknown>;
}

function seedJob(id = JOB, status = "active", workspaces: unknown[] = []): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, team, workspaces)
       VALUES (?, 'Ship it', 'desc', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      status,
      now,
      now,
      JSON.stringify({
        coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
        members: [{ agentId: "worker", role: "worker", mode: "normal" }],
        config: { planApproval: false },
      }),
      JSON.stringify(workspaces),
    );
}

beforeEach(() => {
  vi.clearAllMocks();
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("job_list", () => {
  it("summarises each job without dumping its runs or tasks", async () => {
    seedJob();
    const page = body(await createJobListTool().execute());
    const [summary] = page.jobs as Array<Record<string, unknown>>;

    expect(summary).toEqual({
      id: JOB,
      title: "Ship it",
      status: "active",
      coordinatorRole: "coordinator",
      coordinatorMode: "normal",
      memberCount: 1,
      runCount: 0,
      updatedAt: expect.any(String),
    });
    expect(page).toMatchObject({ shown: 1, matching: 1, total: 1, byStatus: { active: 1 } });
  });

  it("answers an empty page rather than failing on an empty store", async () => {
    const page = body(await createJobListTool().execute());
    expect(page).toMatchObject({ shown: 0, matching: 0, total: 0, jobs: [] });
  });

  it("lists active jobs by default and counts the finished ones it left out", async () => {
    // [BEHAVIOUR, 2026-09-16] A tenant with 201 finished jobs paid 58 KB per
    // call for the whole history when the question was "is one still open?".
    seedJob("done-1", "completed");
    seedJob("done-2", "cancelled");
    seedJob("open-1", "active");
    const page = body(await createJobListTool().execute());
    expect((page.jobs as Array<{ id: string }>).map((job) => job.id)).toEqual(["open-1"]);
    expect(page).toMatchObject({
      shown: 1,
      matching: 1,
      total: 3,
      byStatus: { active: 1, completed: 1, cancelled: 1 },
    });
    expect(String(page.note)).toContain("Only active jobs are listed");
  });

  it("widens to every status on request and narrows by keywords", async () => {
    seedJob("done-1", "completed");
    seedJob("open-1", "active");
    const all = body(await createJobListTool().execute("id", { status: "all" }));
    expect(all).toMatchObject({ shown: 2, matching: 2, total: 2 });
    expect(all.note).toBeUndefined();

    // Every word must land somewhere in title, short description or description.
    const searched = body(await createJobListTool().execute("id", { status: "all", keywords: "SHIP desc" }));
    expect(searched).toMatchObject({ shown: 2, matching: 2 });
    const none = body(await createJobListTool().execute("id", { status: "all", keywords: "ship haiku" }));
    expect(none).toMatchObject({ shown: 0, matching: 0, total: 2 });
  });

  it("pages newest first, says how many rows the limit left out and where the next page starts", async () => {
    seedJob("a", "active");
    seedJob("b", "active");
    seedJob("c", "active");
    const page = body(await createJobListTool().execute("id", { limit: 2 }));
    expect(page).toMatchObject({ shown: 2, matching: 3, total: 3, offset: 0, truncated: true });
    expect(String(page.note)).toContain("1 more active job(s) match; next page: offset: 2");

    const next = body(await createJobListTool().execute("id", { limit: 2, offset: 2 }));
    expect(next).toMatchObject({ shown: 1, matching: 3, total: 3, offset: 2, truncated: false });
    expect(String(next.note)).toContain("Only active jobs are listed");
  });

  it("ranks a keyword in the title above one in the description", async () => {
    const now = new Date().toISOString();
    const insert = getDb().prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, team, workspaces)
       VALUES (?, ?, ?, 'active', ?, ?, ?, '[]')`,
    );
    const team = JSON.stringify({
      coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    });
    // The description-only match is newer, so recency alone would put it first.
    insert.run("in-description", "Weekly digest", "Write three haikus for the digest.", now, now, team);
    insert.run(
      "in-title",
      "Three Haikus",
      "Poems for the operator.",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      team,
    );
    const page = body(await createJobListTool().execute("id", { keywords: "haikus" }));
    expect((page.jobs as Array<{ id: string }>).map((job) => job.id)).toEqual(["in-title", "in-description"]);
    // The tier is on the row, so the order can be read as a ranking rather
    // than inferred from it (0.3.244 shakedown, abnormality 10): a title hit
    // scores 3 per word, a description hit 1.
    expect((page.jobs as Array<{ id: string; relevance: number }>).map((job) => job.relevance)).toEqual([3, 1]);

    // Without keywords there is no ranking to report, so the rows carry no score.
    const unranked = body(await createJobListTool().execute("id", {}));
    expect((unranked.jobs as Array<Record<string, unknown>>).every((job) => !("relevance" in job))).toBe(true);
    expect((unranked.jobs as Array<{ id: string }>).map((job) => job.id)).toEqual(["in-description", "in-title"]);
  });
});

describe("run_complete", () => {
  async function startedRun(): Promise<string> {
    seedJob();
    const created = body(await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile it" }));
    await createRunStartTool().execute("id", { jobId: JOB, runId: created.runId });
    return created.runId as string;
  }

  it("refuses to complete a job in which no task was ever done", async () => {
    // [BEHAVIOUR, 0.3.220 shakedown, task #73] A compile coordinator dropped
    // its one task and completed the run; the job read as done with nothing
    // built.
    const runId = await startedRun();
    const result = body(await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "done" }));
    expect(result).toMatchObject({ error: "nothing_done", tasksCreated: 0 });
    expect(String(result.message)).toContain("job_cancel");
    const runs = await listRuns(JOB);
    expect(runs[0].status).toBe("active");
  });

  function seedTask(runId: string, status: string, id = `task-${status}`): void {
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, sessionKey)
         VALUES (?, ?, ?, 'Compile it', 'desc', ?, 'worker', 'coordinator', ?, 'agent:worker:subagent:x')`,
      )
      .run(id, JOB, runId, status, now);
  }

  it("names the run that keeps the job open", async () => {
    // [BEHAVIOUR, 0.3.221 delta read] "other runs or review work remain" sent
    // the reader to job.get for a reason that was not there.
    const first = await startedRun();
    const second = body(
      await createRunCreateTool().execute("id", { jobId: JOB, instruction: "review the compile output" }),
    );
    const secondRunId = String(second.runId);
    await createRunStartTool().execute("id", { jobId: JOB, runId: secondRunId });
    seedTask(first, "done");
    const result = body(await createRunCompleteTool().execute("id", { jobId: JOB, runId: first, summary: "done" }));
    expect(result).toMatchObject({ completed: true, jobCompleted: false });
    expect(String(result.hint)).toContain(`run ${secondRunId} (active: review the compile output)`);
  });

  it("parks the job for review when a task in the run failed, instead of completing it", async () => {
    // [BEHAVIOUR, task #74] The compile re-drive's only task failed and the
    // job still read completed with runsFailed 0.
    const runId = await startedRun();
    seedTask(runId, "failed");
    const result = body(await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "gave up" }));
    expect(result).toMatchObject({ completed: true, jobCompleted: false });
    const job = await getJob(JOB);
    expect(job?.status).toBe("active");
    expect(String(job?.orchestrator?.needsOperatorReason)).toContain("failed");
  });

  it("refuses to complete a compile job without an accepted build, and completes on one", async () => {
    // [BEHAVIOUR, task #74] "No build was produced" was reported while the
    // build record was still settling; the record is the witness.
    seedJob(JOB, "active", []);
    getDb()
      .prepare("UPDATE jobs SET team = ? WHERE id = ?")
      .run(
        JSON.stringify({
          coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
          members: [{ agentId: "worker", role: "worker", mode: "normal" }],
          config: { workflow: { kind: "flowdown-compile", flowPath: "flows/x/FLOW.md" } },
        }),
        JOB,
      );
    const created = body(await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile" }));
    await createRunStartTool().execute("id", { jobId: JOB, runId: created.runId });
    const runId = created.runId as string;
    seedTask(runId, "done");

    const refused = body(await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "built" }));
    expect(refused).toMatchObject({ error: "build_not_accepted" });

    flowBuildMocks.getFlowBuild.mockReturnValueOnce({ status: "rejected" });
    const rejected = body(
      await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "built", buildId: "flow_build_1" }),
    );
    expect(rejected).toMatchObject({ error: "build_not_accepted", buildId: "flow_build_1", buildStatus: "rejected" });

    flowBuildMocks.getFlowBuild.mockReturnValueOnce({ status: "built" });
    const done = body(
      await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "built", buildId: "flow_build_1" }),
    );
    expect(done).toMatchObject({ completed: true, jobCompleted: true });
  });

  it("completes with nothing done only with a stated reason, recorded on the board", async () => {
    const runId = await startedRun();
    const result = body(
      await createRunCompleteTool().execute("id", {
        jobId: JOB,
        runId,
        summary: "nothing to build",
        nothingDoneReason: "the operator accepted an empty result",
      }),
    );
    expect(result).toMatchObject({ completed: true, jobCompleted: true });
  });
});

describe("run_create", () => {
  const create = () => createRunCreateTool();

  it("creates a PLANNED run, so nothing starts until run_start says so", async () => {
    seedJob();
    const result = await create().execute("id", { jobId: JOB, instruction: "do the thing" });

    expect(body(result)).toMatchObject({ status: "planned", instruction: "do the thing", order: 0 });
    const runs = await listRuns(JOB);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("planned");
    expect(runs[0].coordinatorSessionKey).toBeUndefined();
  });

  it("numbers runs in creation order when no order is given", async () => {
    seedJob();
    await create().execute("id", { jobId: JOB, instruction: "first" });
    const second = await create().execute("id", { jobId: JOB, instruction: "second" });
    expect(body(second).order).toBe(1);
  });

  it("honours an explicit order", async () => {
    seedJob();
    const result = await create().execute("id", { jobId: JOB, instruction: "x", order: 7 });
    expect(body(result).order).toBe(7);
  });

  it("refuses a dependency on a run that does not exist", async () => {
    seedJob();
    const result = await create().execute("id", {
      jobId: JOB,
      instruction: "x",
      dependsOn: ["run-ghost"],
    });

    expect(body(result)).toMatchObject({ error: "invalid_dependencies" });
    expect(body(result).message).toContain("run-ghost");
    // Nothing was written: a rejected create must not leave a half-run behind.
    expect(await listRuns(JOB)).toHaveLength(0);
  });

  it("accepts a dependency on a run that does exist", async () => {
    seedJob();
    const first = body(await create().execute("id", { jobId: JOB, instruction: "first" }));
    const second = await create().execute("id", {
      jobId: JOB,
      instruction: "second",
      dependsOn: [first.runId as string],
    });
    expect(body(second).dependsOn).toEqual([first.runId]);
  });

  it("re-opens a job that had finished, so a new run is not stranded", async () => {
    seedJob(JOB, "completed");
    await create().execute("id", { jobId: JOB, instruction: "more work" });
    const row = getDb().prepare(`SELECT status FROM jobs WHERE id = ?`).get(JOB) as { status: string };
    expect(row.status).toBe("active");
  });

  it("refuses a job that does not exist", async () => {
    const result = await create().execute("id", { jobId: "nope", instruction: "x" });
    expect(body(result)).toMatchObject({ error: "not_found" });
  });
});

describe("run_start", () => {
  async function plannedRun(over: { dependsOn?: string[] } = {}): Promise<string> {
    const created = await createRunCreateTool().execute("id", {
      jobId: JOB,
      instruction: "do the thing",
      ...over,
    });
    return body(created).runId as string;
  }

  it("activates the run and hands back the coordination session key", async () => {
    seedJob();
    const runId = await plannedRun();
    const result = await createRunStartTool().execute("id", { jobId: JOB, runId });

    const payload = body(result, 1);
    expect(payload.runId).toBe(runId);
    expect(payload.coordinatorAgentId).toBe("coord");
    expect(payload.coordinationSessionKey).toContain(JOB);
    expect(payload.nextTool).toBe("teammate");
    expect(payload.nextAction).toBe("start");
    // The coordinator chat is named after the job, not the task's first line.
    expect(payload.suggestedTitle).toBe("Ship it");

    const run = (await listRuns(JOB)).find((r) => r.id === runId)!;
    expect(run.status).toBe("active");
    expect(run.coordinatorSessionKey).toBe(payload.coordinationSessionKey);
  });

  it("creates NO planning task: the coordinator decides on wake whether it needs one", async () => {
    seedJob();
    const runId = await plannedRun();
    await createRunStartTool().execute("id", { jobId: JOB, runId });

    const tasks = getDb().prepare(`SELECT id FROM tasks WHERE jobId = ?`).all(JOB);
    expect(tasks).toEqual([]);
  });

  it("refuses while a dependency has not finished, and names what it waits on", async () => {
    seedJob();
    const blocker = await plannedRun();
    const dependent = await plannedRun({ dependsOn: [blocker] });

    const result = await createRunStartTool().execute("id", { jobId: JOB, runId: dependent });
    expect(body(result)).toMatchObject({
      error: "dependencies_blocked",
      waitingOn: [blocker],
    });
    expect((await listRuns(JOB)).find((r) => r.id === dependent)!.status).toBe("planned");
  });

  it("starts once the dependency is done", async () => {
    // The control for the case above: the same run, the same dependency, one
    // status changed.
    seedJob();
    const blocker = await plannedRun();
    const dependent = await plannedRun({ dependsOn: [blocker] });
    getDb().prepare(`UPDATE runs SET status = 'done' WHERE id = ?`).run(blocker);

    await createRunStartTool().execute("id", { jobId: JOB, runId: dependent });
    expect((await listRuns(JOB)).find((r) => r.id === dependent)!.status).toBe("active");
  });

  it("refuses a run that has already finished", async () => {
    seedJob();
    const runId = await plannedRun();
    for (const status of ["done", "failed", "cancelled"]) {
      getDb().prepare(`UPDATE runs SET status = ? WHERE id = ?`).run(status, runId);
      const result = await createRunStartTool().execute("id", { jobId: JOB, runId });
      expect(body(result), status).toMatchObject({ error: "invalid_status" });
    }
  });

  it("refuses when the gateway's spawn depth cannot support delegation", async () => {
    // Below 2 there is no room for a coordinator to spawn a worker, so the
    // refusal names the config key rather than failing later at spawn time.
    seedJob();
    const runId = await plannedRun();
    const result = await createRunStartTool(1).execute("id", { jobId: JOB, runId });

    expect(body(result)).toMatchObject({ error: "config_required" });
    expect(body(result).message).toContain("maxSpawnDepth");
  });

  it("re-opens a job that had finished", async () => {
    seedJob();
    const runId = await plannedRun();
    getDb().prepare(`UPDATE jobs SET status = 'completed' WHERE id = ?`).run(JOB);

    await createRunStartTool().execute("id", { jobId: JOB, runId });
    const row = getDb().prepare(`SELECT status FROM jobs WHERE id = ?`).get(JOB) as { status: string };
    expect(row.status).toBe("active");
  });

  it("refuses a run that is not on the job", async () => {
    seedJob();
    const result = await createRunStartTool().execute("id", { jobId: JOB, runId: "run-ghost" });
    expect(body(result)).toMatchObject({ error: "not_found" });
  });
});

describe("job_workspace_repair", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ws-repair-"));
  });

  afterEach(() => {
    nodeFs.rmSync(tmp, { recursive: true, force: true });
  });

  it("says there is nothing to do for a job with no workspaces", async () => {
    seedJob();
    const result = await createJobWorkspaceRepairTool().execute("id", { jobId: JOB });
    expect(body(result)).toMatchObject({ status: "ok", repaired: 0 });
  });

  it("refuses to repair a link whose directory is gone", async () => {
    // The distinction that matters: re-linking a directory that exists is a
    // repair; re-creating one that does not would invent a workspace and hide
    // the real problem.
    seedJob(JOB, "active", [
      { provider: "local", uri: nodePath.join(tmp, "missing"), label: "gone", workspaceId: "ws-dead" },
    ]);

    const result = await createJobWorkspaceRepairTool().execute("id", { jobId: JOB });
    const payload = body(result);
    expect(payload).toMatchObject({ status: "errors", repaired: 0, errors: 1 });
    expect(JSON.stringify(payload.details)).toContain("Directory does not exist on disk");
  });

  it("refuses a non-local workspace rather than guessing", async () => {
    seedJob(JOB, "active", [{ provider: "gdrive", uri: "gdrive://abc", label: "remote", workspaceId: "ws-dead" }]);
    const payload = body(await createJobWorkspaceRepairTool().execute("id", { jobId: JOB }));
    expect(payload).toMatchObject({ status: "errors", errors: 1 });
    expect(JSON.stringify(payload.details)).toContain("cannot auto-repair");
  });

  it("refuses a path that exists but is not a directory", async () => {
    const file = nodePath.join(tmp, "a-file");
    nodeFs.writeFileSync(file, "x");
    seedJob(JOB, "active", [{ provider: "local", uri: file, label: "file", workspaceId: "ws-dead" }]);

    const payload = body(await createJobWorkspaceRepairTool().execute("id", { jobId: JOB }));
    expect(JSON.stringify(payload.details)).toContain("not a directory");
  });

  it("refuses a job that does not exist", async () => {
    const result = await createJobWorkspaceRepairTool().execute("id", { jobId: "nope" });
    expect(body(result)).toMatchObject({ error: "not_found" });
  });
});
