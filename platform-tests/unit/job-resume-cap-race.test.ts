/**
 * A job with a resume cap of 3 is never dispatched four times.
 *
 * If the budget is read from the job handed to `resumeJob`, outside any lock,
 * and the counter is written afterwards, two passes on the same tick both see
 * `attempts=2 < 3`, both pass the gate and both inject. Each dispatch re-sends
 * the whole context of the coordinator session.
 *
 * Counting after the dispatch cannot prevent this, so the counter is the
 * reservation: taken under the job lock, re-checked against the stored job,
 * and released if the dispatch itself throws.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeJob } from "../../runtime/src/jobs/orchestrator/orchestrator.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import type { TaggedLogger } from "../../runtime/src/logging/tagged-log.js";
import type { Job, Run, WorkspaceRef } from "../../runtime/src/orchestration/types.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

// Capacity is not what this suite is about: say "available" to both questions
// so the only thing standing between a pass and a dispatch is the budget.
vi.mock("../../runtime/src/jobs/orchestrator/provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));

let onInitLocalWorkspace: ((original: () => Promise<WorkspaceRef>) => Promise<WorkspaceRef>) | null = null;

vi.mock("../../runtime/src/workspaces/files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/workspaces/files.js")>();
  return {
    ...actual,
    initLocalWorkspace: async (jobId: string, uri?: string) => {
      const runOriginal = () => actual.initLocalWorkspace(jobId, uri);
      return onInitLocalWorkspace ? await onInitLocalWorkspace(runOriginal) : await runOriginal();
    },
  };
});

const JOB_ID = "job-2666-cap";
const RUN_ID = "run-2666-cap";
const SESSION_KEY = "coordination:job-2666-cap";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

/** The live shape at 10:29:42: two attempts already spent, cap 3. */
function makeJob(resumeAttempts: number): Job {
  return {
    id: JOB_ID,
    title: "True Motion Works Service Rollout",
    description: "A job whose coordinator is being recovered during a throttle.",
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
    orchestrator: {
      needsResume: true,
      needsResumeReason: "Task stuck in claimed for 15m (agent likely died)",
      needsResumeSince: minutesAgo(20),
      resumeAttempts,
    },
  } as Job;
}

function makeRun(): Run {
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

async function arrange(resumeAttempts: number): Promise<void> {
  await saveJob(makeJob(resumeAttempts));
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, []);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-resume-cap-race-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  onInitLocalWorkspace = null;
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("2666 the resume cap under concurrent passes", () => {
  it("dispatches ONCE when two passes race the last attempt", async () => {
    await arrange(2);
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    // Two sweeps on the same tick, each with its own read of the job -- which
    // is how the live pair arose.
    const [jobA, jobB] = [(await getJob(JOB_ID)) as Job, (await getJob(JOB_ID)) as Job];
    await Promise.all([resumeJob(jobA, subagentRun, makeLogger()), resumeJob(jobB, subagentRun, makeLogger())]);

    // The whole point: the expensive thing happened once, not twice.
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(3);
  });

  it("dispatches ONCE when a slow workspace backfill finishes after another pass already claimed the last attempt", async () => {
    await arrange(2);
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    let markPassBInWorkspace!: () => void;
    const passBInWorkspace = new Promise<void>((resolve) => {
      markPassBInWorkspace = resolve;
    });
    let releasePassB!: () => void;
    const passBReleased = new Promise<void>((resolve) => {
      releasePassB = resolve;
    });

    // Hold Pass B inside ensureJobWorkspace -> initLocalWorkspace while Pass A
    // finishes workspace backfill, reserves attempt 3 under withJobLock,
    // dispatches, and records lastResumedAt.
    let heldFirst = false;
    onInitLocalWorkspace = async (original) => {
      if (!heldFirst) {
        heldFirst = true;
        markPassBInWorkspace();
        await passBReleased;
      }
      return await original();
    };

    const [jobA, jobB] = [(await getJob(JOB_ID)) as Job, (await getJob(JOB_ID)) as Job];
    const passB = resumeJob(jobB, subagentRun, makeLogger());
    await passBInWorkspace;

    expect(await resumeJob(jobA, subagentRun, makeLogger())).toBe(true);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(3);

    releasePassB();
    const passBResumed = await passB;

    // Pass B's stale workspace write must not clobber Pass A's reservation or
    // lastResumedAt and let Pass B dispatch a second time on the last attempt.
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect(passBResumed).toBe(false);
    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.resumeAttempts).toBe(3);
    expect(stored?.orchestrator?.lastResumedAt).toBeTruthy();
  });

  it("still blocks at the cap when the passes are sequential", async () => {
    // The inversion. Serialising must not turn the cap into a suggestion: the
    // third attempt is allowed, the fourth is not.
    await arrange(2);
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());
    await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(3);
  });

  it("spends an attempt on a dispatch that goes out", async () => {
    // The other inversion: reserving must not stop ordinary resumes counting.
    await arrange(0);
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(1);
  });

  it("gives the attempt back when the dispatch itself throws", async () => {
    // Before the reservation a throwing dispatch cost nothing, because the
    // counter was written after it. That stays true.
    await arrange(1);
    const subagentRun = vi.fn(async () => {
      throw new Error("gateway refused the injection");
    });

    const resumed = await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());

    expect(resumed).toBe(false);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(1);
  });
});
