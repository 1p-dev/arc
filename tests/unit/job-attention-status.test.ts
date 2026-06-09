import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { clearJobs, getJob, listJobsView, saveJob, saveRuns, saveTasks } from "../../plugin/src/registry.js";
import { createJobResumeTool } from "../../plugin/src/tools/job-resume.js";
import { createJobStatusTool } from "../../plugin/src/tools/job-status.js";
import type { Job, Run, Task } from "../../plugin/src/types.js";

let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easy-job-attention-"));
  setDbPathForTests(join(dir, "orchestration.db"));
  await clearJobs();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("job attention status", () => {
  it("surfaces needsOperatorAt as an attention state with clear actions", async () => {
    const now = new Date().toISOString();
    const job = fixtureJob({
      status: "completed",
      orchestrator: {
        needsOperatorAt: now,
        needsOperatorReason: "Job finished with failed runs; awaiting operator review.",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "failed")]);
    await saveTasks(job.id, [fixtureTask(job.id, "failed")]);

    const result = await createJobStatusTool().execute("tool", { jobId: job.id });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.attention).toMatchObject({
      state: "needs_attention",
      flags: [{
        kind: "needs_operator",
        label: "Needs attention",
        raisedAt: now,
      }],
    });
    expect(payload.attention.recommendedActions[0]).toMatchObject({
      tool: "job_resume",
      clears: ["needsOperatorAt", "needsOperatorReason", "bailedOutAt", "operatorAlertedAt"],
    });
    expect(payload.tasks).toMatchObject({ failed: 1, dropped: 0, cancelled: 0 });
    expect(payload.runsByStatus).toMatchObject({ failed: 1 });

    const listed = await listJobsView({ view: "needs_input" });
    expect(listed.jobs.map((j) => j.id)).toContain(job.id);
    expect(listed.counts.needs_input).toBe(1);
    expect(listed.jobs[0].orchestrator).toMatchObject({
      needsOperatorAt: now,
      needsOperatorReason: "Job finished with failed runs; awaiting operator review.",
    });
  });

  it("lets job_resume clear attention flags and reactivate an attention-parked completed job", async () => {
    const job = fixtureJob({
      status: "completed",
      orchestrator: {
        needsOperatorAt: "2026-06-09T10:00:00.000Z",
        needsOperatorReason: "Dirty terminal job.",
        bailedOutAt: "2026-06-09T10:01:00.000Z",
        operatorAlertedAt: "2026-06-09T10:02:00.000Z",
        resumeAttempts: 3,
      },
    });
    await saveJob(job);

    const result = await createJobResumeTool().execute("tool", {
      jobId: job.id,
      reason: "Operator reviewed the failure and wants the coordinator to retry the failed task.",
    });
    const payload = JSON.parse(result.content[0].text);
    const after = await getJob(job.id);

    expect(payload).toMatchObject({
      jobStatus: "active",
      resumed: true,
      cleared: {
        needsOperatorAt: "2026-06-09T10:00:00.000Z",
        needsOperatorReason: "Dirty terminal job.",
        bailedOutAt: "2026-06-09T10:01:00.000Z",
      },
    });
    expect(after?.status).toBe("active");
    expect(after?.orchestrator).toMatchObject({
      needsResume: true,
      resumeAttempts: 0,
    });
    expect(after?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(after?.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(after?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(after?.orchestrator?.operatorAlertedAt).toBeUndefined();
  });
});

function fixtureJob(overrides: Partial<Job> = {}): Job {
  const now = new Date().toISOString();
  return {
    id: "job-attention-1",
    title: "Attention job",
    description: "Test job",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: ["run-attention-1"],
    ...overrides,
  };
}

function fixtureRun(jobId: string, status: Run["status"]): Run {
  return {
    id: "run-attention-1",
    jobId,
    instruction: "Run",
    createdAt: new Date().toISOString(),
    status,
    tasks: ["task-attention-1"],
    dependsOn: [],
    order: 0,
  };
}

function fixtureTask(jobId: string, status: Task["status"]): Task {
  return {
    id: "task-attention-1",
    jobId,
    runId: "run-attention-1",
    title: "Task",
    description: "Task",
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
  };
}
