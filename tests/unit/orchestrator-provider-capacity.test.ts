import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import type { TaggedLogger } from "../../plugin/src/log.js";
import { resumeJob } from "../../plugin/src/orchestrator.js";
import { getJob, saveJob, saveRuns, saveTasks } from "../../plugin/src/registry.js";
import type { Job, Run } from "../../plugin/src/types.js";

// What the provider-capacity gate sees. `null` = capacity available.
const capacity = { hold: null as { retryAt: number | null } | null };

vi.mock("../../plugin/src/provider-capacity.js", () => ({
  providerCapacityHold: async () => capacity.hold,
}));

const JOB_ID = "job-provider-capacity";
const RUN_ID = "run-provider-capacity";
const SESSION_KEY = "coordination:job-provider-capacity";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Rate-limited coordinator",
    description: "A job whose coordinator needs resuming during a provider outage.",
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
      needsResumeReason: "Run has no tasks",
      needsResumeSince: minutesAgo(20),
    },
    ...overrides,
  };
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

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-provider-capacity-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  capacity.hold = null;
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, []);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The reported failure: a coordinator died on its first turn because every
// provider was rate-limited, the watchdog resumed it into the same wall, and
// three of those spent the budget and bailed the job out -- over a condition
// that clears by itself in under an hour.
describe("resumeJob provider-capacity hold", () => {
  it("defers the resume and spends no budget while every provider is cooled", async () => {
    const retryAt = Date.now() + 20 * 60_000;
    capacity.hold = { retryAt };
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    const job = (await getJob(JOB_ID)) as Job;
    const resumed = await resumeJob(job, subagentRun, makeLogger());

    expect(resumed).toBe(false);
    expect(subagentRun).not.toHaveBeenCalled();
    const stored = await getJob(JOB_ID);
    // Budget untouched, request still armed: the next tick after the cooldown
    // expires resumes normally with no attempt burnt.
    expect(stored?.orchestrator?.resumeAttempts ?? 0).toBe(0);
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(stored?.orchestrator?.operatorAlertedAt).toBeUndefined();
  });

  it("records the wait so the job reads as waiting rather than idle", async () => {
    const retryAt = Date.now() + 20 * 60_000;
    capacity.hold = { retryAt };

    const job = (await getJob(JOB_ID)) as Job;
    await resumeJob(job, vi.fn(async () => ({ runId: "unused" })), makeLogger());

    expect((await getJob(JOB_ID))?.orchestrator?.waitingOnProviderUntil).toBe(
      new Date(retryAt).toISOString(),
    );
  });

  it("holds repeatedly without ever consuming an attempt", async () => {
    capacity.hold = { retryAt: Date.now() + 20 * 60_000 };
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    for (let i = 0; i < 5; i += 1) {
      const job = (await getJob(JOB_ID)) as Job;
      await resumeJob(job, subagentRun, makeLogger());
    }

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.resumeAttempts ?? 0).toBe(0);
    expect(stored?.orchestrator?.bailedOutAt).toBeUndefined();
    expect(subagentRun).not.toHaveBeenCalled();
  });

  // A ceiling with no clock (disabled account, revoked auth, exhausted credit)
  // is NOT something waiting fixes. Falling through to the normal path is what
  // eventually puts it in front of the operator.
  it("does not hold when the exhaustion carries no reset time", async () => {
    capacity.hold = { retryAt: null };
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));

    const job = (await getJob(JOB_ID)) as Job;
    await resumeJob(job, subagentRun, makeLogger());

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(1);
  });

  it("resumes normally once capacity returns, clearing the recorded wait", async () => {
    capacity.hold = { retryAt: Date.now() + 20 * 60_000 };
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));
    await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());
    expect((await getJob(JOB_ID))?.orchestrator?.waitingOnProviderUntil).toBeDefined();

    capacity.hold = null;
    const resumed = await resumeJob((await getJob(JOB_ID)) as Job, subagentRun, makeLogger());

    expect(resumed).toBe(true);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.resumeAttempts).toBe(1);
    expect(stored?.orchestrator?.waitingOnProviderUntil).toBeUndefined();
  });
});
