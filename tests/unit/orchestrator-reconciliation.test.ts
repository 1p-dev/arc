import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import type { TaggedLogger } from "../../plugin/src/log.js";
import { checkJob } from "../../plugin/src/orchestrator.js";
import {
  getJob,
  insertTask,
  saveJob,
  saveRuns,
  saveTasks,
} from "../../plugin/src/registry.js";
import type { Job, Run, Task } from "../../plugin/src/types.js";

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
});
