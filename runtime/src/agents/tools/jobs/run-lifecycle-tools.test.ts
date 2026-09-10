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
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../easy-db/orchestration-store.js";
import { listRuns } from "../../../jobs/store/runs.js";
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
    const result = await createJobListTool().execute();
    const [summary] = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Array<
      Record<string, unknown>
    >;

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
  });

  it("answers an empty list rather than failing on an empty store", async () => {
    const result = await createJobListTool().execute();
    expect(JSON.parse((result as { content: Array<{ text: string }> }).content[0].text)).toEqual([]);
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
