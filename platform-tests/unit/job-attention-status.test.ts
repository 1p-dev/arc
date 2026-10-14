import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { clearJobs, getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { listJobsView } from "../../runtime/src/jobs/store/job-views.js";
import { listMessages } from "../../runtime/src/jobs/store/mailbox.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import { createJobCloseTool } from "../../runtime/src/agents/tools/jobs/job-close.js";
import { createJobCancelTool } from "../../runtime/src/agents/tools/jobs/job-cancel.js";
import { createJobResumeTool } from "../../runtime/src/agents/tools/jobs/job-resume.js";
import { createJobStatusTool } from "../../runtime/src/agents/tools/jobs/job-status.js";
import { createRunCompleteTool } from "../../runtime/src/agents/tools/jobs/run-complete.js";
import { createTaskCompleteTool } from "../../runtime/src/agents/tools/jobs/task-complete.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "player-one-job-attention-"));
  setDbPathForTests(join(dir, "orchestration.db"));
  await clearJobs();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("job attention status", () => {
  it("records a clean job completion as positive operator news", async () => {
    const job = fixtureJob({ createdBySession: "agent:origin:aa:operator-chat" });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    // Since 0.3.221 a run cannot complete a job in which no task was ever
    // done (task #73).
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    const result = await createRunCompleteTool(deliver).execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "Everything finished successfully.",
    });
    const payload = JSON.parse(result.content[0].text);

    const operatorMessage = (await listMessages(job.id)).find(
      (message) => message.toAgentId === "operator",
    );
    expect(operatorMessage).toMatchObject({
      subject: "Job complete: Attention job",
      inputNeeded: false,
    });
    expect(payload).toMatchObject({
      completed: true,
      jobStatus: "completed",
      jobCompleted: true,
      hint: expect.stringMatching(/do not call job_close/i),
    });
    expect(payload.completionTurn).toBe("queued");
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:origin:aa:operator-chat",
        idempotencyKey: "job-completion:job-attention-1",
        input: expect.objectContaining({ kind: "system", type: "job-completion" }),
      }),
    );
    expect((await getJob(job.id))?.orchestrator?.completionNotifiedAt).toBeTruthy();
  });

  it("notifies the originating chat when a job is cancelled", async () => {
    const job = fixtureJob({ createdBySession: "agent:origin:aa:operator-chat" });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-2", status: "queued" });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    await saveTasks(job.id, [fixtureTask(job.id, "claimed")]);

    const result = await createJobCancelTool(
      "agent:coordinator:subagent:job-attention-1",
      undefined,
      deliver,
    ).execute("tool", {
      jobId: job.id,
      reason: "The operator stopped this job.",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      status: "ok",
      // Was `cancelled: true`; job_cancel starts cancellation, it does not
      // complete it (#461).
      cancellation: "requested",
      cancellationTurn: "queued",
    });
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:origin:aa:operator-chat",
        idempotencyKey: "job-cancelled:job-attention-1",
        input: expect.objectContaining({
          kind: "system",
          type: "job-cancelled",
          data: expect.objectContaining({
            reason: "The operator stopped this job.",
          }),
        }),
      }),
    );
    expect((await getJob(job.id))?.orchestrator).toMatchObject({
      cancellationReason: "The operator stopped this job.",
      cancellationNotifiedAt: expect.any(String),
    });
  });

  it("keeps stored run status distinct from task-derived completion progress", async () => {
    const job = fixtureJob();
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    const result = await createJobStatusTool().execute("tool", { jobId: job.id });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.runs[0]).toMatchObject({
      id: "run-attention-1",
      status: "active",
      taskProgressStatus: "done",
    });
    expect(payload.runsByStatus).toMatchObject({ active: 1, done: 0 });
    expect(payload.runsAwaitingCompletion).toEqual([{
      runId: "run-attention-1",
      action: "run_complete",
      reason: "All tasks are done, but the stored coordinator run is still active.",
    }]);
    expect(payload).not.toHaveProperty("availableAgents");
  });

  it("reports authoritative runs missing from the denormalised job order", async () => {
    const job = fixtureJob();
    const followUpRun: Run = {
      ...fixtureRun(job.id, "done"),
      id: "run-follow-up-2",
      instruction: "Completed follow-up",
      createdAt: "2026-07-21T12:00:00.000Z",
      tasks: [],
      order: 1,
    };
    await saveJob(job);
    await saveRuns(job.id, [
      { ...fixtureRun(job.id, "done"), createdAt: "2026-07-21T11:00:00.000Z" },
      followUpRun,
    ]);

    const result = await createJobStatusTool().execute("tool", { jobId: job.id });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.runs.map((run: Run) => run.id)).toEqual([
      "run-attention-1",
      followUpRun.id,
    ]);
    expect(payload.job.runs).toEqual(["run-attention-1", followUpRun.id]);
    expect(payload.runs[1]).toMatchObject({
      id: followUpRun.id,
      status: "done",
      taskProgressStatus: "done",
    });
    expect(payload.runsByStatus).toMatchObject({ done: 2 });
  });

  it("rejects run completion while a task is still active", async () => {
    const job = fixtureJob();
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    await saveTasks(job.id, [fixtureTask(job.id, "claimed")]);

    const result = await createRunCompleteTool().execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "A stale recovery reminder said this run was finished.",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({ error: "run_has_active_tasks" });
    expect(payload.message).toContain("task-attention-1 (claimed)");
    expect((await getJob(job.id))?.status).toBe("active");
    const status = await createJobStatusTool().execute("tool", { jobId: job.id });
    expect(JSON.parse(status.content[0].text).runs[0].status).toBe("active");
  });

  it("does not auto-close the last run while operator input is pending", async () => {
    const job = fixtureJob({
      orchestrator: {
        pendingReview: {
          summary: "Choose a delivery target.",
          questions: ["Which target should be used?"],
          requestedAt: "2026-07-31T10:00:00.000Z",
        },
        needsOperatorAt: "2026-07-31T10:01:00.000Z",
        needsOperatorReason: "Waiting for a delivery target.",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    // Since 0.3.221 a run cannot complete a job in which no task was ever
    // done (task #73).
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    const result = await createRunCompleteTool().execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "The final run completed.",
    });
    const payload = JSON.parse(result.content[0].text);

    const after = await getJob(job.id);
    expect(after?.status).toBe("active");
    expect(after?.orchestrator?.pendingReview).toMatchObject({
      summary: "Choose a delivery target.",
    });
    expect(payload).toMatchObject({
      jobStatus: "active",
      jobCompleted: false,
      completionTurn: "skipped",
      hint: expect.stringMatching(/remains open/i),
    });
    expect((await listJobsView({ view: "needs_input" })).jobs.map((listed) => listed.id)).toContain(job.id);
  });

  it("does not auto-close the final task while operator input is pending", async () => {
    const job = fixtureJob({
      orchestrator: {
        pendingReview: {
          summary: "Choose a delivery target.",
          questions: ["Which target should be used?"],
          requestedAt: "2026-07-31T10:00:00.000Z",
        },
        needsOperatorAt: "2026-07-31T10:01:00.000Z",
        needsOperatorReason: "Waiting for a delivery target.",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "done")]);
    await saveTasks(job.id, [fixtureTask(job.id, "claimed")]);

    await createTaskCompleteTool().execute("tool", {
      jobId: job.id,
      taskId: "task-attention-1",
      result: "The final task completed.",
    });

    const after = await getJob(job.id);
    expect(after?.status).toBe("active");
    expect(after?.orchestrator?.pendingReview).toMatchObject({
      summary: "Choose a delivery target.",
    });
    expect((await listJobsView({ view: "needs_input" })).jobs.map((listed) => listed.id)).toContain(job.id);
  });

  it("does not auto-close terminal-looking work while an answered decision still needs resumed work", async () => {
    const job = fixtureJob({
      orchestrator: {
        needsResume: true,
        needsResumeReason: "Resume with the operator's delivery decision.",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    // Since 0.3.221 a run cannot complete a job in which no task was ever
    // done (task #73).
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    const result = await createRunCompleteTool().execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "The planning run completed.",
    });
    const payload = JSON.parse(result.content[0].text);

    const after = await getJob(job.id);
    expect(after?.status).toBe("active");
    expect(after?.orchestrator?.needsResume).toBe(true);
    expect(payload).toMatchObject({
      jobStatus: "active",
      jobCompleted: false,
      completionTurn: "skipped",
    });
  });

  it("clears stale attention flags when a clean job genuinely auto-closes", async () => {
    const job = fixtureJob({
      orchestrator: {
        needsOperatorAt: "2026-07-31T10:01:00.000Z",
        needsOperatorReason: "Stale steering state.",
        bailedOutAt: "2026-07-31T10:02:00.000Z",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active")]);
    // Since 0.3.221 a run cannot complete a job in which no task was ever
    // done (task #73); a genuinely clean close has one.
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    await createRunCompleteTool().execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "The final run completed.",
    });

    const after = await getJob(job.id);
    expect(after?.status).toBe("completed");
    expect(after?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(after?.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(after?.orchestrator?.bailedOutAt).toBeUndefined();
    expect((await listJobsView({ view: "needs_input" })).jobs).toHaveLength(0);
  });

  it("keeps a dirty terminal job marked for operator review", async () => {
    const job = fixtureJob({ runs: ["run-attention-1", "run-failed-1"] });
    const failedRun = {
      ...fixtureRun(job.id, "failed"),
      id: "run-failed-1",
      instruction: "Failed run",
      tasks: [],
    };
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "active"), failedRun]);
    // The dirty close needs work that was attempted (task #73): the failed
    // run's task failed with it.
    await saveTasks(job.id, [fixtureTask(job.id, "failed")]);

    await createRunCompleteTool().execute("tool", {
      jobId: job.id,
      runId: "run-attention-1",
      summary: "The remaining run finished.",
    });

    const operatorMessage = (await listMessages(job.id)).find(
      (message) => message.toAgentId === "operator",
    );
    expect(operatorMessage).toMatchObject({
      subject: "Job needs review: Attention job",
      inputNeeded: true,
    });
  });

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

  it("job_close clears bailedOutAt / needsOperatorAt / pendingReview so the UI badge resolves", async () => {
    // A coordinator that bailed or parked the job in pending-review
    // leaves bailedOutAt / needsOperatorAt / pendingReview on the row.
    // Per ui/src/lib/jobState.ts those flags outrank the wire status,
    // so a closed job that still has them set keeps showing as
    // "Needs attention" or "Needs input" in every list view. job_close
    // must clear them when the operator chooses to close.
    const job = fixtureJob({
      status: "active",
      orchestrator: {
        needsOperatorAt: "2026-06-19T14:00:00.000Z",
        needsOperatorReason: "Coordinator bailed out before completion.",
        bailedOutAt: "2026-06-19T14:00:01.000Z",
        pendingReview: {
          summary: "stuck on a roster choice",
          questions: ["use list_main or create a new list?"],
          requestedAt: "2026-06-19T13:59:00.000Z",
          callingSession: "agent:main:aa:test",
        },
        needsResume: true,
        needsResumeReason: "Operator answer pending",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "done")]);
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    const result = await createJobCloseTool().execute("tool", {
      jobId: job.id,
      summary: "Operator decided to close.",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.closed).toBe(true);

    const after = await getJob(job.id);
    expect(after?.status).toBe("completed");
    // Every operator-action flag the UI uses to surface "Needs attention" or
    // "Needs input" must be cleared so the badge resolves to "Completed".
    expect(after?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(after?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(after?.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(after?.orchestrator?.pendingReview).toBeUndefined();
    expect(after?.orchestrator?.needsResume).toBe(false);
    expect(after?.orchestrator?.needsResumeReason).toBeUndefined();
    expect(after?.orchestrator?.needsResumeSince).toBeUndefined();
  });

  it("job_close also clears operatorAlertedAt and operatorBubbleAt so a future re-bail bubbles again", async () => {
    const job = fixtureJob({
      status: "active",
      orchestrator: {
        bailedOutAt: "2026-06-19T15:00:00.000Z",
        operatorAlertedAt: "2026-06-19T15:00:01.000Z",
        operatorBubbleAt: "2026-06-19T15:00:02.000Z",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "done")]);
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    await createJobCloseTool().execute("tool", { jobId: job.id, summary: "ok" });

    const after = await getJob(job.id);
    expect(after?.status).toBe("completed");
    expect(after?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(after?.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(after?.orchestrator?.operatorBubbleAt).toBeUndefined();
  });

  it("job_close on a clean active job leaves the orchestrator state minimally touched", async () => {
    // Smoke check: when there's nothing to clear, job_close still works
    // and doesn't accidentally wipe completionNotifiedAt or other
    // book-keeping fields that aren't operator-action flags.
    const job = fixtureJob({
      status: "active",
      orchestrator: {
        completionNotifiedAt: "2026-06-19T14:50:00.000Z",
        resumeAttempts: 1,
        lastResumedAt: "2026-06-19T14:52:00.000Z",
      },
    });
    await saveJob(job);
    await saveRuns(job.id, [fixtureRun(job.id, "done")]);
    await saveTasks(job.id, [fixtureTask(job.id, "done")]);

    await createJobCloseTool().execute("tool", { jobId: job.id, summary: "ok" });

    const after = await getJob(job.id);
    expect(after?.status).toBe("completed");
    expect(after?.orchestrator?.completionNotifiedAt).toBe("2026-06-19T14:50:00.000Z");
    expect(after?.orchestrator?.resumeAttempts).toBe(1);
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
