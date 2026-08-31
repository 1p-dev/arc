import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import type { TaggedLogger } from "../../easyclaw/src/logging/tagged-log.js";
import { checkJob, resumeJob, type SubagentRun } from "../../easyclaw/src/jobs/orchestrator/orchestrator.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { insertTask, saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import {
  createJobProvideInputTool,
  createJobRequestInputTool,
} from "../../easyclaw/src/agents/tools/jobs/job-operator-input.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-orchestrator-reconciliation";
const RUN_ID = "run-orchestrator-reconciliation";
const OLD = "2000-01-01T00:00:00.000Z";

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Reconciliation test",
    description: "Prove the orchestrator checks current state before recovery.",
    status: "active",
    createdAt: OLD,
    updatedAt: OLD,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
    ...overrides,
  };
}

function makeRun(status: Run["status"] = "active"): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Run the test",
    createdAt: OLD,
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
  };
}

function makeTask(id: string, status: Task["status"], overrides: Partial<Task> = {}): Task {
  return {
    id,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: id,
    description: id,
    status,
    dependsOn: [],
    createdBy: "test",
    createdAt: OLD,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
    ...overrides,
  };
}

function makeLogger(): TaggedLogger {
  return {
    info: vi.fn(),
    infoDedup: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as TaggedLogger;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-reconciliation-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("orchestrator state reconciliation", () => {
  it("does not persist an all-tasks-terminal recovery after a task is claimed", async () => {
    const job = makeJob({ orchestrator: { resumeAttempts: 3 } });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [makeTask("finished", "done", { completedAt: OLD })]);

    const subagentRun = vi.fn(async () => ({ runId: "unexpected" }));
    const checking = checkJob(job, makeLogger(), subagentRun);

    // The first task snapshot has already been read when this microtask runs.
    // The final, locked reconciliation must see the newly claimed task.
    let insertion: Promise<void> | undefined;
    queueMicrotask(() => {
      insertion = insertTask(
        JOB_ID,
        makeTask("late-worker", "claimed", {
          assignedTo: "worker",
          claimedAt: new Date().toISOString(),
        }),
      );
    });

    await checking;
    await insertion;

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(subagentRun).not.toHaveBeenCalled();
  });

  it("does not replay old terminal tasks immediately after a job is reactivated", async () => {
    const job = makeJob({ updatedAt: new Date().toISOString() });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [makeTask("old-terminal-task", "done", { completedAt: OLD })]);

    const subagentRun = vi.fn(async () => ({ runId: "unexpected" }));
    await checkJob(job, makeLogger(), subagentRun);

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("active");
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    expect(subagentRun).not.toHaveBeenCalled();
  });

  it("gives the coordinator time to handle a newly failed task", async () => {
    const now = new Date().toISOString();
    const job = makeJob({ updatedAt: now });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [makeTask("new-failure", "failed", { completedAt: now })]);

    const subagentRun = vi.fn(async () => ({ runId: "unexpected" }));
    await checkJob(job, makeLogger(), subagentRun);

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    expect(subagentRun).not.toHaveBeenCalled();
  });

  it("clears a resume-limit attention alert when live work supersedes it", async () => {
    const job = makeJob({
      orchestrator: {
        needsResume: false,
        resumeAttempts: 3,
        bailedOutAt: OLD,
        needsOperatorAt: OLD,
        needsOperatorReason: "Resume blocked by maxResumeAttempts=3.",
        operatorAlertedAt: OLD,
        operatorBubbleAt: OLD,
      },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [
      makeTask("live-worker", "claimed", {
        assignedTo: "worker",
        claimedAt: new Date().toISOString(),
      }),
    ]);

    await checkJob(job, makeLogger());

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored?.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(stored?.orchestrator?.operatorBubbleAt).toBeUndefined();
  });

  it("does not auto-complete a done run whilst one of its tasks is still active", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun("done")]);
    await saveTasks(JOB_ID, [
      makeTask("live-worker", "claimed", {
        assignedTo: "worker",
        claimedAt: new Date().toISOString(),
      }),
    ]);

    await checkJob(job, makeLogger());

    expect((await getJob(JOB_ID))?.status).toBe("active");
  });

  it("keeps an answered approval resumable when the planning work is already done (#150)", async () => {
    const job = makeJob({
      workspaces: [{ provider: "local", uri: tmpDir }],
      orchestrator: {
        pendingReview: {
          summary: "Approve the plan before the build starts.",
          questions: ["Proceed with the approved plan?"],
          requestedAt: OLD,
        },
      },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun("done")]);
    await saveTasks(JOB_ID, [makeTask("planning", "done", { completedAt: OLD })]);

    const result = await createJobProvideInputTool().execute("tool", {
      jobId: JOB_ID,
      answer: "Approved. Proceed with the build.",
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ status: "ok", state: "resuming" });

    const answered = await getJob(JOB_ID);
    expect(answered).not.toBeNull();
    await checkJob(answered!, makeLogger());

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("active");
    expect(stored?.orchestrator?.pendingReview).toBeUndefined();
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toContain("Approved. Proceed with the build.");

    // Typed as the SubagentRun it stands in for, so the recorded call carries
    // the params this case reads back.
    const subagentRun = vi.fn<SubagentRun>(async () => ({ runId: "approval-resume" }));
    await resumeJob(stored!, subagentRun, makeLogger());

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect(subagentRun.mock.calls[0][0].message).toContain("Approved. Proceed with the build.");
    let resumed = await getJob(JOB_ID);
    expect(resumed?.status).toBe("active");
    expect(resumed?.orchestrator?.pendingReview).toBeUndefined();
    expect(resumed?.orchestrator?.needsResume).toBe(true);

    // Queueing the coordinator is not progress by itself. A poll in this gap
    // must keep the job resumable rather than completing the finished plan.
    await checkJob(resumed!, makeLogger());
    resumed = await getJob(JOB_ID);
    expect(resumed?.status).toBe("active");
    expect(resumed?.orchestrator?.needsResume).toBe(true);

    // Once the resumed coordinator records execution work, reconciliation can
    // retire the request without reviving the answered review.
    await saveRuns(JOB_ID, [
      makeRun("done"),
      {
        ...makeRun("active"),
        id: "run-execution",
        instruction: "Execute the approved plan",
        createdAt: "2999-01-01T00:00:00.000Z",
      },
    ]);
    await checkJob(resumed!, makeLogger());

    const progressing = await getJob(JOB_ID);
    expect(progressing?.status).toBe("active");
    expect(progressing?.orchestrator?.pendingReview).toBeUndefined();
    expect(progressing?.orchestrator?.needsResume).toBe(false);
  });

  it("does not resume a clean completed job and clears stale resume-limit attention", async () => {
    const job = makeJob({
      status: "completed",
      orchestrator: {
        needsResume: false,
        resumeAttempts: 3,
        needsOperatorAt: OLD,
        needsOperatorReason: "Resume blocked by maxResumeAttempts=3.",
        operatorAlertedAt: OLD,
      },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun("done")]);
    await saveTasks(JOB_ID, [makeTask("completed-work", "done", { completedAt: OLD })]);

    const subagentRun = vi.fn(async () => ({ runId: "must-not-run" }));
    const resumed = await resumeJob(job, subagentRun, makeLogger());

    expect(resumed).toBe(false);
    expect(subagentRun).not.toHaveBeenCalled();
    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("completed");
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored?.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(stored?.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(stored?.orchestrator?.resumeAttempts).toBe(3);
  });

  it("does not overwrite completion when a dispatched resume returns late", async () => {
    const job = makeJob({
      orchestrator: {
        needsResume: true,
        needsResumeReason: "Continue remaining work.",
        needsResumeSince: OLD,
      },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun("active")]);
    await saveTasks(JOB_ID, [makeTask("remaining-work", "pending")]);

    const subagentRun = vi.fn(async () => {
      const completed = await getJob(JOB_ID);
      completed!.status = "completed";
      completed!.orchestrator = { needsResume: false };
      completed!.updatedAt = new Date().toISOString();
      await saveJob(completed!);
      return { runId: "late-resume" };
    });
    const resumed = await resumeJob(job, subagentRun, makeLogger());

    expect(resumed).toBe(false);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("completed");
    expect(stored?.orchestrator?.needsResume).toBe(false);
    expect(stored?.orchestrator?.resumeAttempts).toBeUndefined();
  });

  it("does not overwrite a review raised during terminal-state reconciliation (#150)", async () => {
    const job = makeJob({ createdBySession: "agent:main:aa:approval-test" });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun("done")]);
    await saveTasks(JOB_ID, [makeTask("planning", "done", { completedAt: OLD })]);

    const checking = checkJob(job, makeLogger());
    let requesting: Promise<unknown> | undefined;
    queueMicrotask(() => {
      requesting = createJobRequestInputTool().execute("tool", {
        jobId: JOB_ID,
        summary: "Approve the plan before the build starts.",
        questions: ["Proceed with the approved plan?"],
      });
    });

    await checking;
    await requesting;

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("active");
    expect(stored?.orchestrator?.pendingReview).toMatchObject({
      summary: "Approve the plan before the build starts.",
      questions: ["Proceed with the approved plan?"],
    });
    expect(stored?.orchestrator?.needsResume).toBe(false);
  });
});
