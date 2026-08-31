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

// What the provider-capacity gate sees. `null` = capacity available.
const capacity = {
  hold: null as { retryAt: number | null } | null,
  // The chain-scoped answer (#505), asked only after `hold` says available and
  // only once a resume has already been spent.
  chainHold: null as { retryAt: number | null; chain: string[] } | null,
  chainAsked: 0,
};

vi.mock("../../easyclaw/src/jobs/orchestrator/provider-capacity.js", () => ({
  providerCapacityHold: async () => capacity.hold,
  chainCapacityHold: async () => {
    capacity.chainAsked += 1;
    return capacity.chainHold;
  },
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
  capacity.chainHold = null;
  capacity.chainAsked = 0;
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

// #505. The instance-wide question above is the reported loop: every model in
// the coordinator's chain is cooled down, one free account on an unrelated
// provider makes it report available, and the next resume dies on its first
// model call. The gate now asks about the chain the turn would walk -- but only
// after the cheap question said yes, and only once a resume has been spent.
describe("resumeJob chain-scoped capacity hold (#505)", () => {
  const CHAIN = ["anthropic/claude-opus-5", "anthropic/claude-sonnet-5"];

  it("holds on the chain when the instance says available and an attempt is already spent", async () => {
    // The incident shape: instance-wide available (a Groq account is free),
    // the all-Anthropic chain exhausted, and one resume already burned.
    capacity.hold = null;
    const retryAt = Date.now() + 15 * 60_000;
    capacity.chainHold = { retryAt, chain: CHAIN };
    await saveJob(makeJob({ orchestrator: { needsResume: true, resumeAttempts: 1 } }));
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));
    const log = makeLogger();

    const job = (await getJob(JOB_ID)) as Job;
    const resumed = await resumeJob(job, subagentRun, log);

    expect(resumed).toBe(false);
    expect(subagentRun).not.toHaveBeenCalled();
    const stored = await getJob(JOB_ID);
    // Bounded: the wait is the chain's own soonest expiry, written where
    // job_status reads it, and no further attempt was spent on the dead chain.
    expect(stored?.orchestrator?.waitingOnProviderUntil).toBe(new Date(retryAt).toISOString());
    expect(stored?.orchestrator?.resumeAttempts).toBe(1);
    // Recorded: the trail names the scope and the chain, so forensics can tell
    // this hold from the instance-wide one.
    const held = (log.info as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => (c[0] as { evt?: string })?.evt === "resume-held-by-chain-capacity",
    );
    expect(held).toBeDefined();
    expect(held?.[0]).toMatchObject({ scope: "chain", chain: CHAIN.join(",") });
  });

  it("asks the chain question on the FIRST resume too, and holds (2666)", async () => {
    // This gate used to be skipped until an attempt had already been spent, so
    // the one dispatch that carries the whole coordinator context -- the one a
    // task reset fires -- was the only one never asked. On the live tenant that
    // is the dispatch that went out into a chain already known to be throttled.
    capacity.hold = null;
    capacity.chainHold = { retryAt: Date.now() + 15 * 60_000, chain: CHAIN };
    await saveJob(makeJob({ orchestrator: { needsResume: true, resumeAttempts: 0 } }));

    const job = (await getJob(JOB_ID)) as Job;
    const dispatch = vi.fn(async () => ({ runId: "unused" }));
    await resumeJob(job, dispatch, makeLogger());

    expect(capacity.chainAsked).toBe(1);
    // Held, not dispatched: nothing was spent discovering what the gate knew.
    expect(dispatch).not.toHaveBeenCalled();
    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts ?? 0).toBe(0);
  });

  it("does not ask the chain question when the instance-wide hold already answered", async () => {
    capacity.hold = { retryAt: Date.now() + 20 * 60_000 };
    capacity.chainHold = { retryAt: Date.now() + 15 * 60_000, chain: CHAIN };
    await saveJob(makeJob({ orchestrator: { needsResume: true, resumeAttempts: 2 } }));

    const job = (await getJob(JOB_ID)) as Job;
    await resumeJob(job, vi.fn(async () => ({ runId: "unused" })), makeLogger());

    expect(capacity.chainAsked).toBe(0);
  });

  it("gives back the attempt that only discovered the throttle (2666)", async () => {
    // The attempt was spent dispatching into a chain that turned out to still
    // be throttled. It bought no work, so the budget gets it back -- otherwise
    // three throttles exhaust a job's whole recovery allowance.
    capacity.hold = null;
    capacity.chainHold = { retryAt: Date.now() + 15 * 60_000, chain: CHAIN };
    const spentAt = minutesAgo(1);
    await saveJob(
      makeJob({ orchestrator: { needsResume: true, resumeAttempts: 3, lastResumedAt: spentAt } }),
    );

    await resumeJob((await getJob(JOB_ID)) as Job, vi.fn(async () => ({ runId: "unused" })), makeLogger());

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.resumeAttempts).toBe(2);
    expect(stored?.orchestrator?.refundedResumeAt).toBe(spentAt);
  });

  it("refunds that attempt once, not once per tick", async () => {
    // A throttle lasts many sweeps. Without the marker the counter would walk
    // down to zero and the cap would stop meaning anything.
    capacity.hold = null;
    capacity.chainHold = { retryAt: Date.now() + 15 * 60_000, chain: CHAIN };
    const spentAt = minutesAgo(1);
    await saveJob(
      makeJob({ orchestrator: { needsResume: true, resumeAttempts: 3, lastResumedAt: spentAt } }),
    );

    for (let tick = 0; tick < 3; tick += 1) {
      await resumeJob((await getJob(JOB_ID)) as Job, vi.fn(async () => ({ runId: "unused" })), makeLogger());
    }

    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(2);
  });

  it("cannot take the budget below zero", async () => {
    capacity.hold = null;
    capacity.chainHold = { retryAt: Date.now() + 15 * 60_000, chain: CHAIN };
    await saveJob(
      makeJob({ orchestrator: { needsResume: true, resumeAttempts: 0, lastResumedAt: minutesAgo(1) } }),
    );

    await resumeJob((await getJob(JOB_ID)) as Job, vi.fn(async () => ({ runId: "unused" })), makeLogger());

    expect((await getJob(JOB_ID))?.orchestrator?.resumeAttempts).toBe(0);
  });

  it("a resume that died on the WORK stays charged", async () => {
    // The inversion. The chain is healthy, so no hold is taken, this branch is
    // never reached, and the attempt the job spent on real work is kept -- plus
    // the new one it is about to spend.
    capacity.hold = null;
    capacity.chainHold = null;
    await saveJob(
      makeJob({ orchestrator: { needsResume: true, resumeAttempts: 1, lastResumedAt: minutesAgo(1) } }),
    );

    await resumeJob((await getJob(JOB_ID)) as Job, vi.fn(async () => ({ runId: "unused" })), makeLogger());

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.resumeAttempts).toBe(2);
    expect(stored?.orchestrator?.refundedResumeAt).toBeUndefined();
  });

  it("never waits for ever: a chain with no window falls through to the budget and says so", async () => {
    // Every account on the chain is unusable for a reason waiting will not fix
    // (disabled, dead). "held for ever" must never be the reading, so the gate
    // records the hold with no retryAt, names the next step, and does NOT
    // return early -- the existing budget-and-escalate path runs.
    capacity.hold = null;
    capacity.chainHold = { retryAt: null, chain: CHAIN };
    await saveJob(makeJob({ orchestrator: { needsResume: true, resumeAttempts: 1 } }));
    const subagentRun = vi.fn(async () => ({ runId: "unused" }));
    const log = makeLogger();

    const job = (await getJob(JOB_ID)) as Job;
    await resumeJob(job, subagentRun, log);

    const held = (log.info as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => (c[0] as { evt?: string })?.evt === "resume-held-by-chain-capacity",
    );
    expect(held?.[0]).toMatchObject({ scope: "chain", retryAt: "none", next: "budget-and-escalate" });
    // Not a wait: nothing was written as a wait, and the resume proceeded into
    // the budget path (an attempt is spent) rather than parking the job.
    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.waitingOnProviderUntil).toBeUndefined();
    expect(stored?.orchestrator?.resumeAttempts ?? 0).toBeGreaterThan(1);
  });
});
