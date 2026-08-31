/**
 * Zendesk 2666: a job with a resume cap of 3 dispatched FOUR times.
 *
 * From the tenant's log, both lines from the same health-check tag, 170ms
 * apart, same coordinator session:
 *
 *   10:29:42.708 evt=resume-dispatched attempt=3 mode=inject
 *   10:29:42.878 evt=resume-dispatched attempt=4 mode=inject
 *   10:29:53.413 evt=resume-blocked-by-cap cap=3
 *
 * The budget was read from the job handed to `resumeJob`, outside any lock,
 * while the counter was written afterwards. Two passes on the same tick both
 * saw `attempts=2 < 3`, both passed the gate, and both injected. The cap only
 * noticed ten seconds later, by which time the expensive part had happened
 * twice: each dispatch re-sends the whole context of a coordinator session
 * that had been alive since 20 August.
 *
 * Counting after the dispatch cannot prevent this, so the counter became the
 * reservation: taken under the job lock, re-checked against the stored job,
 * and released if the dispatch itself throws.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import type { TaggedLogger } from "../../easyclaw/src/logging/tagged-log.js";
import { resumeJob } from "../../easyclaw/src/jobs/orchestrator/orchestrator.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import type { Job, Run } from "../../easyclaw/src/orchestration/types.js";

// Capacity is not what this suite is about: say "available" to both questions
// so the only thing standing between a pass and a dispatch is the budget.
vi.mock("../../easyclaw/src/jobs/orchestrator/provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));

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
    await Promise.all([
      resumeJob(jobA, subagentRun, makeLogger()),
      resumeJob(jobB, subagentRun, makeLogger()),
    ]);

    // The whole point: the expensive thing happened once, not twice.
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(3);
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
