import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import type { TaggedLogger } from "../../plugin/src/log.js";
import { checkJob } from "../../plugin/src/orchestrator.js";
import { resumeTriggerStillApplies } from "../../plugin/src/orchestrator-reconciliation.js";
import { getJob, saveJob, saveRuns, saveTasks } from "../../plugin/src/registry.js";
import type { Job, Run, Task } from "../../plugin/src/types.js";

// The coordinator's transcript decides whether the orchestrator believes a
// session exists (zombie reaper) and whether it is mid-turn (liveness). Both
// matter here: issue #315's coordinator was alive and had spoken, which is
// exactly what puts it past the zombie reaper and into the blind spot.
const transcript = { ageMs: null as number | null };

vi.mock("../../plugin/src/coordination-context.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../plugin/src/coordination-context.js")
  >("../../plugin/src/coordination-context.js");
  return { ...actual, transcriptAgeMs: () => transcript.ageMs };
});

const JOB_ID = "job-taskless-active-run";
const RUN_ID = "run-taskless-active-run";
const SESSION_KEY = "coordination:job-taskless-active-run";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Taskless active run",
    description: "A coordinator that planned but never created the first task.",
    status: "active",
    createdAt: minutesAgo(60),
    updatedAt: minutesAgo(60),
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

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: minutesAgo(60),
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: SESSION_KEY,
    ...overrides,
  };
}

function makeTask(id: string, status: Task["status"]): Task {
  return {
    id,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: id,
    description: id,
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: minutesAgo(5),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-taskless-run-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  // Alive, but not mid-turn: the coordinator spoke, then ended its turn.
  transcript.ageMs = 30 * 60_000;
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("taskless active run watchdog (#315)", () => {
  it("resumes a coordinator that produced a plan but no first task", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toMatch(/job_request_input/);
  });

  // The gates below are what stop the watchdog interrupting the very turn it
  // is meant to rescue. They pass without the fix too -- their job is to fail
  // if the trigger is ever widened past the shape that actually stalls.
  it("leaves a coordinator alone whilst it is still within the planning window", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ createdAt: minutesAgo(5) })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("leaves a coordinator alone whilst its transcript shows it mid-turn", async () => {
    transcript.ageMs = 30_000;
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("does not fire once the run has a task of its own", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [makeTask("first-task", "pending")]);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResumeReason ?? "").not.toMatch(/still has no tasks/);
  });

  it("keeps a job parked when it is already awaiting operator input", async () => {
    const job = makeJob({
      orchestrator: {
        pendingReview: {
          question: "Which account should I bill this to?",
          requestedAt: minutesAgo(45),
        },
      },
    } as Partial<Job>);
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("drops the nudge when the coordinator creates a task before it is dispatched", async () => {
    expect(
      resumeTriggerStillApplies({
        trigger: { kind: "taskless-active-run", runId: RUN_ID },
        tasks: [makeTask("first-task", "pending")],
        runs: [makeRun()],
        activities: [],
        now: Date.now(),
        idleThresholdMs: 2 * 60_000,
      }),
    ).toBe(false);
  });

  it("keeps the nudge whilst the run is still empty", async () => {
    expect(
      resumeTriggerStillApplies({
        trigger: { kind: "taskless-active-run", runId: RUN_ID },
        tasks: [],
        runs: [makeRun()],
        activities: [],
        now: Date.now(),
        idleThresholdMs: 2 * 60_000,
      }),
    ).toBe(true);
  });
});
