import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { createJobCancelTool } from "../../easyclaw/src/agents/tools/jobs/job-cancel.js";
import { createJobResumeTool } from "../../easyclaw/src/agents/tools/jobs/job-resume.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { listRuns, saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { listTasks, saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import { listWorkerRuns, recordWorkerSpawn } from "../../easyclaw/src/jobs/store/worker-ledger.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-resume-cancelled";
const RUN_ID = "run-resume-cancelled";
const OLD_RUN_ID = "run-resume-cancelled-older";

function iso(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Cancelled then resumed",
    description: "Round-trips a cancellation.",
    status: "active",
    createdAt: iso(90),
    updatedAt: iso(90),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID, OLD_RUN_ID],
  };
}

function makeRun(id: string, minutesAgo: number, status: Run["status"] = "active"): Run {
  return {
    id,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: iso(minutesAgo),
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: `coordination:${id}`,
  };
}

function makeTask(id: string, status: Task["status"], runId = RUN_ID): Task {
  return {
    id,
    jobId: JOB_ID,
    runId,
    title: id,
    description: id,
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: iso(20),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

async function seed(tasks: Task[], runs?: Run[]): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, runs ?? [makeRun(RUN_ID, 60), makeRun(OLD_RUN_ID, 80, "pending")]);
  await saveTasks(JOB_ID, tasks);
}

const cancelTool = () =>
  createJobCancelTool("agent:main:test", vi.fn(async () => ({ runId: "stop" })) as never);
const resumeTool = () => createJobResumeTool();

async function call(tool: { execute: (id: string, p: Record<string, unknown>) => unknown }, params: Record<string, unknown>) {
  const result = (await tool.execute("t", params)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-resume-cancelled-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("resuming a cancelled job", () => {
  it("brings the job, its runs, tasks and workers back", async () => {
    await seed([
      makeTask("t-pending", "pending"),
      makeTask("t-claimed", "claimed"),
      makeTask("t-approved", "approved"),
    ]);
    recordWorkerSpawn({
      jobId: JOB_ID,
      runId: RUN_ID,
      taskId: "t-claimed",
      agentId: "worker",
      workerSessionKey: "agent:worker:subagent:w1",
      coordinatorSessionKey: `coordination:${RUN_ID}`,
    } as never);

    await call(cancelTool(), { jobId: JOB_ID, reason: "operator changed their mind" });
    expect((await getJob(JOB_ID))?.status).toBe("cancelled");

    const resumed = await call(resumeTool(), { jobId: JOB_ID, reason: "picking it back up" });

    expect(resumed.status).toBe("ok");
    expect(resumed.revived).toMatchObject({ fromStatus: "cancelled", runs: 2, tasks: 3, workers: 1 });

    const job = await getJob(JOB_ID);
    expect(job?.status).toBe("active");
    expect(job?.orchestrator?.needsResume).toBe(true);

    // Exactly one run takes over as active, and it is the newest, so the
    // coordinator continues in the session it already had.
    const runs = await listRuns(JOB_ID);
    expect(runs.filter((r) => r.status === "active").map((r) => r.id)).toEqual([RUN_ID]);
    expect(runs.find((r) => r.id === OLD_RUN_ID)?.status).toBe("pending");
    expect(resumed.revived.activeRunId).toBe(RUN_ID);

    // Every cancelled task is runnable again with its epitaph cleared.
    const tasks = await listTasks(JOB_ID);
    expect(tasks.every((t) => t.status === "pending")).toBe(true);
    expect(tasks.every((t) => !t.result?.startsWith("Cancelled:"))).toBe(true);
    expect(tasks.every((t) => t.completedAt === undefined)).toBe(true);

    // The worker session is usable again rather than a tombstone.
    const workers = listWorkerRuns({ jobId: JOB_ID, includeTerminal: true });
    expect(workers).toHaveLength(1);
    expect(workers[0].status).toBe("running");
    expect(workers[0].endedAt).toBeUndefined();
  });

  it("does not resurrect work that finished or failed on its own", async () => {
    await seed([
      makeTask("t-done", "done"),
      makeTask("t-failed", "failed"),
      makeTask("t-dropped", "dropped"),
      makeTask("t-pending", "pending"),
    ]);

    await call(cancelTool(), { jobId: JOB_ID, reason: "stop" });
    const resumed = await call(resumeTool(), { jobId: JOB_ID, reason: "resume" });

    // Only the one task the cancellation actually cancelled comes back.
    expect(resumed.revived.tasks).toBe(1);
    const byId = Object.fromEntries((await listTasks(JOB_ID)).map((t) => [t.id, t.status]));
    expect(byId).toMatchObject({
      "t-done": "done",
      "t-failed": "failed",
      "t-dropped": "dropped",
      "t-pending": "pending",
    });
  });

  it("tells the coordinator what it is walking back into", async () => {
    await seed([makeTask("t1", "claimed")]);
    await call(cancelTool(), { jobId: JOB_ID, reason: "stop" });
    await call(resumeTool(), { jobId: JOB_ID, reason: "resume" });

    const { listMessages } = await import("../../easyclaw/src/jobs/store/mailbox.js");
    const body = (await listMessages(JOB_ID)).at(-1)?.body ?? "";
    expect(body).toMatch(/revived/i);
    expect(body).toMatch(/worker_list/);
    expect(body).toMatch(/told to stop/i);
  });

  it("still refuses a job that is waiting on the operator", async () => {
    await seed([makeTask("t1", "pending")]);
    const job = (await getJob(JOB_ID)) as Job;
    job.orchestrator = {
      pendingReview: { summary: "Which account?", requestedAt: iso(5) },
    } as never;
    await saveJob(job);

    const result = await call(resumeTool(), { jobId: JOB_ID, reason: "resume" });
    expect(result.error).toBe("pending_review");
  });

  it("resumes an active job without inventing a revival", async () => {
    await seed([makeTask("t1", "pending")]);

    const result = await call(resumeTool(), { jobId: JOB_ID, reason: "clear the flag" });

    expect(result.status).toBe("ok");
    expect(result.revived).toBeUndefined();
    expect((await listRuns(JOB_ID)).find((r) => r.id === RUN_ID)?.status).toBe("active");
  });

  it("resumes a completed job, which used to need an attention flag", async () => {
    await seed([makeTask("t1", "done")]);
    const job = (await getJob(JOB_ID)) as Job;
    job.status = "completed";
    await saveJob(job);

    const result = await call(resumeTool(), { jobId: JOB_ID, reason: "more to do" });

    expect(result.status).toBe("ok");
    expect((await getJob(JOB_ID))?.status).toBe("active");
  });

  // Guards the "one active run" invariant: a second coordinator on the same job
  // is what the lane-discipline work was written to prevent.
  it("never creates a second active run when one survived", async () => {
    await saveJob(makeJob());
    await saveRuns(JOB_ID, [makeRun(RUN_ID, 60, "cancelled"), makeRun(OLD_RUN_ID, 80, "active")]);
    await saveTasks(JOB_ID, []);
    const job = (await getJob(JOB_ID)) as Job;
    job.status = "cancelled";
    await saveJob(job);

    await call(resumeTool(), { jobId: JOB_ID, reason: "resume" });

    const active = (await listRuns(JOB_ID)).filter((r) => r.status === "active");
    expect(active.map((r) => r.id)).toEqual([OLD_RUN_ID]);
  });

  it("is idempotent when resumed twice", async () => {
    await seed([makeTask("t1", "claimed")]);
    await call(cancelTool(), { jobId: JOB_ID, reason: "stop" });

    const first = await call(resumeTool(), { jobId: JOB_ID, reason: "resume" });
    const second = await call(resumeTool(), { jobId: JOB_ID, reason: "resume again" });

    expect(first.revived.tasks).toBe(1);
    // Nothing is cancelled any more, so the second resume revives nothing and
    // must not disturb the board it already restored.
    expect(second.revived).toBeUndefined();
    expect((await listTasks(JOB_ID)).map((t) => t.status)).toEqual(["pending"]);
    expect((await listRuns(JOB_ID)).filter((r) => r.status === "active")).toHaveLength(1);
  });
});
