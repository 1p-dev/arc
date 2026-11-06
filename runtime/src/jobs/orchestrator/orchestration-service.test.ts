/**
 * The orchestration service loop.
 *
 * It is the plugin's namesake and the thing that runs on every tenant: a 30 s
 * sweep that recovers stuck tasks, resumes idle coordinators and delivers the
 * end-of-job turn to the operator. `createOrchestrationService` had no test of
 * any kind, which the chunk PLAN names as its own risk line.
 *
 * What is pinned is the shape of the tick, because that is what a move can
 * quietly change:
 *
 *   - startup recovery runs BEFORE the first tick is armed, and it triages
 *     in-flight work rather than resetting it wholesale: a claimed task that
 *     still has a worker session gets a resume nudge (the session keeps its
 *     context), everything else is reset for the coordinator to re-pick-up.
 *   - its periodic work is three jobs on the gateway's maintenance scheduler
 *     (#13), registered by `start()` and taken out by `stop()`: the job sweep
 *     and the sync-operation poll every 30 s, and the DB pass hourly, its first
 *     run where the pass's own hour leaves it. A failure in one costs the
 *     others nothing.
 *   - the completion and cancellation turns drain EVEN WHEN the resource
 *     governor holds recovery: a held tick must not strand an operator
 *     notification, which is a different thing from a worker being reaped.
 *   - a throwing sweep logs and keeps its job alive; one bad sweep must not
 *     silently end the service for the life of the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  governorHoldsRecovery: vi.fn(async () => false),
  runDbMaintenance: vi.fn(async (_log?: unknown, _opts?: { force?: boolean }) => undefined),
  pollRunningSyncOperations: vi.fn(async () => undefined),
}));

vi.mock("./resource-governor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./resource-governor.js")>()),
  governorHoldsRecovery: mocks.governorHoldsRecovery,
}));
vi.mock("../../infra/db-maintenance/maintenance-pass.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/db-maintenance/maintenance-pass.js")>()),
  runDbMaintenance: mocks.runDbMaintenance,
}));
vi.mock("../../workspaces/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/sync.js")>()),
  pollRunningSyncOperations: mocks.pollRunningSyncOperations,
}));

import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../gateway/maintenance-scheduler.js";
import { setDbMaintenanceLastRunForTests } from "../../infra/db-maintenance/maintenance-pass.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { deleteJob, getJob } from "../store/jobs.js";
import { createOrchestrationService } from "./orchestrator.js";

const POLL_MS = 30_000;
const HOUR_MS = 60 * 60_000;
// The three jobs fall due together, and the scheduler starts each from a fresh
// timer, so the sweep, declared third, runs a couple of milliseconds after the
// 30 s mark. The first advance in a case covers that; later ones keep the gap.
const FIRST_SWEEP_MS = POLL_MS + 10;
const OPERATOR = "agent:main:aa:operator-chat";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const ctx = { logger } as never;

function seedJob(
  id: string,
  status: string,
  over: { createdBySession?: string | null; orchestrator?: unknown } = {},
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, createdBySession, orchestrator)
       VALUES (?, 'job', 'desc', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      status,
      now,
      now,
      over.createdBySession === undefined ? OPERATOR : over.createdBySession,
      over.orchestrator ? JSON.stringify(over.orchestrator) : null,
    );
}

function seedRun(jobId: string, id: string, status: string, summary?: string): void {
  getDb()
    .prepare(
      `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", summary)
       VALUES (?, ?, 'go', ?, ?, 0, ?)`,
    )
    .run(id, jobId, new Date().toISOString(), status, summary ?? null);
}

function seedTask(jobId: string, id: string, status: string, over: { sessionKey?: string } = {}): void {
  getDb()
    .prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, createdBy, createdAt, sessionKey)
       VALUES (?, ?, 'run-1', 'a task', 'desc', ?, 'coordinator', ?, ?)`,
    )
    .run(id, jobId, status, new Date().toISOString(), over.sessionKey ?? null);
}

function deliverSpy() {
  const calls: Array<{ sessionKey: string; input: { type?: string } }> = [];
  const fn = vi.fn(async (params: { sessionKey: string; input: { type?: string } }) => {
    calls.push(params);
    return { deliveryId: "d", status: "queued" as const };
  });
  return { fn, calls };
}

/** The gateway's maintenance scheduler, which the service's jobs join. */
let gateway: MaintenanceScheduler;

function scheduledJobs(): Array<[string, number]> {
  return gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.governorHoldsRecovery.mockResolvedValue(false);
  vi.useFakeTimers();
  setDbPathForTests(":memory:");
  __resetMaintenanceRegistrationsForTest();
  gateway = startMaintenanceScheduler({
    jobs: [],
    acceptRegistrations: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
});

afterEach(async () => {
  void gateway.stop({ timeoutMs: 0 });
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  setDbMaintenanceLastRunForTests(0);
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  // `deleteJob` reaches the session-input queue in 1p.db; under vitest that
  // is an in-memory connection, and it is this file's to close.
  closePlayerOneDb();
});

describe("startup recovery, before the first tick", () => {
  it("nudges a claimed task that still has its worker session, and does not reset it", async () => {
    seedJob("job-a", "active");
    seedTask("job-a", "task-live", "claimed", { sessionKey: "agent:worker:job-a:task-live" });
    const service = createOrchestrationService({});

    await service.start(ctx);

    const job = await getJob("job-a");
    const nudges = job?.orchestrator?.taskResumeNudges ?? [];
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toMatchObject({
      taskId: "task-live",
      sessionKey: "agent:worker:job-a:task-live",
      reason: "Gateway restart -- worker session still has context",
    });
    // The worker keeps its context, so the coordinator is NOT re-armed.
    expect(job?.orchestrator?.needsResume).toBeFalsy();
    await service.stop();
  });

  it("re-arms the coordinator for in-flight work that has no session to nudge", async () => {
    seedJob("job-b", "active");
    seedTask("job-b", "task-planning", "planning");
    const service = createOrchestrationService({});

    await service.start(ctx);

    const job = await getJob("job-b");
    expect(job?.orchestrator?.needsResume).toBe(true);
    expect(job?.orchestrator?.needsResumeReason).toContain("Gateway restart");
    expect(job?.orchestrator?.resumeAttempts).toBe(0);
    await service.stop();
  });

  it("leaves a job with nothing in flight alone", async () => {
    seedJob("job-c", "active");
    seedTask("job-c", "task-done", "done");
    const service = createOrchestrationService({});

    await service.start(ctx);

    const job = await getJob("job-c");
    expect(job?.orchestrator?.needsResume).toBeFalsy();
    expect(job?.orchestrator?.taskResumeNudges ?? []).toHaveLength(0);
    await service.stop();
  });

  it("runs before the first tick is armed", async () => {
    // Ordering matters: a tick that beat the recovery would see the in-flight
    // task as live work and skip the triage entirely.
    seedJob("job-d", "active");
    seedTask("job-d", "task-planning", "planning");
    const service = createOrchestrationService({});

    await service.start(ctx);
    // No timer has fired yet, and the recovery has already written.
    expect(mocks.runDbMaintenance).not.toHaveBeenCalled();
    expect((await getJob("job-d"))?.orchestrator?.needsResume).toBe(true);
    await service.stop();
  });
});

describe("the periodic jobs", () => {
  it("joins the maintenance scheduler as three jobs, in the order the old tick ran them", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);

    expect(scheduledJobs()).toEqual([
      ["db-maintenance", HOUR_MS],
      ["workspace-sync-operations-poll", POLL_MS],
      ["job-orchestration-sweep", POLL_MS],
    ]);
    await service.stop();
  });

  it("does not sweep or poll before the 30-second cadence, and does on it", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    // One sweep reads the governor once.
    expect(mocks.governorHoldsRecovery).not.toHaveBeenCalled();
    expect(mocks.pollRunningSyncOperations).not.toHaveBeenCalled();
    expect(mocks.runDbMaintenance).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS - (POLL_MS - 1));
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.pollRunningSyncOperations).toHaveBeenCalledTimes(1);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(2);
    expect(mocks.pollRunningSyncOperations).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("runs the DB pass hourly, not on every sweep", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(POLL_MS + HOUR_MS - 1_000);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);
    expect(mocks.governorHoldsRecovery.mock.calls.length).toBeGreaterThan(100);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("starts the DB pass where the hour since the last one left it, after an in-process restart", async () => {
    // The pass's window outlives the service: a stop and start twenty minutes
    // after the last pass must not run it again at 30 s, nor wait a whole hour.
    setDbMaintenanceLastRunForTests(Date.now() - 20 * 60_000);
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(40 * 60_000 - 1_000);
    expect(mocks.runDbMaintenance).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  // Background Tasks (#69): Run now forces the pass inside its hour, since the
  // operator was told it would run, and a failed pass counts as a failure
  // there, without a second log line (the pass logs its own).
  it("forces the DB pass on Run now, and counts a pass that fails", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    expect(mocks.runDbMaintenance).toHaveBeenLastCalledWith(expect.anything(), { force: false });

    mocks.runDbMaintenance.mockRejectedValueOnce(new Error("no such table: domain_events"));
    expect(gateway.tasks.runNow("db-maintenance").ok).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(2);
    expect(mocks.runDbMaintenance).toHaveBeenLastCalledWith(expect.anything(), { force: true });
    const row = gateway.tasks.listTasks().tasks.find((task) => task.name === "db-maintenance");
    expect(row).toMatchObject({
      label: "Database maintenance",
      lastRun: { result: "failed" },
      lastFailure: { message: "no such table: domain_events" },
      sinceStart: { runs: 2, failures: 1 },
    });
    await service.stop();
  });

  it("stops when told to, and leaves the scheduler", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(1);

    await service.stop();
    expect(scheduledJobs()).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR_MS * 2);
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.pollRunningSyncOperations).toHaveBeenCalledTimes(1);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);
  });

  it("replaces its jobs on a second start rather than running them twice", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);
    await service.start(ctx);

    expect(scheduledJobs()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(1);
    await service.stop();
    expect(scheduledJobs()).toEqual([]);
  });

  it("survives a throwing sweep and keeps sweeping", async () => {
    // One bad sweep must not silently end the service for the life of the
    // process -- the failure is logged and the next sweep runs.
    mocks.governorHoldsRecovery.mockRejectedValueOnce(new Error("db busy"));
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("poll-error"));

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mocks.governorHoldsRecovery).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("still sweeps when the DB pass and the sync poll fail", async () => {
    // They used to share one tick, where the first failure skipped the rest.
    mocks.runDbMaintenance.mockRejectedValueOnce(new Error("disk full"));
    mocks.pollRunningSyncOperations.mockRejectedValueOnce(new Error("rclone gone"));
    seedJob("job-done", "completed");
    seedRun("job-done", "run-1", "done", "Done despite the rest.");
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);
    const errors = logger.error.mock.calls.map(([line]) => String(line));
    expect(errors).toEqual([
      expect.stringMatching(/^(?=.*poll-error)(?=.*poll=db-maintenance)(?=.*disk full)/),
      expect.stringMatching(/^(?=.*poll-error)(?=.*poll=workspace-sync-operations-poll)(?=.*rclone gone)/),
    ]);
    expect(deliver.calls).toHaveLength(1);
    await service.stop();
  });
});

describe("the end-of-job turns", () => {
  it("delivers the completion turn once, with the last done run's summary", async () => {
    seedJob("job-done", "completed");
    seedRun("job-done", "run-1", "done", "Shipped all five stages.");
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(deliver.calls).toHaveLength(1);
    expect(deliver.calls[0].sessionKey).toBe(OPERATOR);
    expect(deliver.calls[0].input.type).toBe("job-completion");

    // Stamped, so the next tick does not tell the operator twice.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(deliver.calls).toHaveLength(1);
    await service.stop();
  });

  it("delivers the cancellation turn for a cancelled job", async () => {
    seedJob("job-cancelled", "cancelled");
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(deliver.calls).toHaveLength(1);
    expect(deliver.calls[0].input.type).toBe("job-cancelled");
    await service.stop();
  });

  it("says nothing about a job with no operator chat to address", async () => {
    seedJob("job-orphan", "completed", { createdBySession: null });
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(deliver.calls).toEqual([]);
    await service.stop();
  });

  it("delivers nothing at all when no session-input runtime was injected", async () => {
    seedJob("job-done-2", "completed");
    const service = createOrchestrationService({});
    await service.start(ctx);
    await expect(vi.advanceTimersByTimeAsync(POLL_MS)).resolves.not.toThrow();
    await service.stop();
  });
});

describe("the resource-governor hold", () => {
  it("still drains an operator notification while recovery is held", async () => {
    // The distinction the comment in the loop makes: a held tick must not
    // strand a completion the operator is waiting on. Reaping a worker and
    // telling someone a job finished are different risks.
    mocks.governorHoldsRecovery.mockResolvedValue(true);
    seedJob("job-held", "completed");
    seedRun("job-held", "run-1", "done", "Finished under pressure.");
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(deliver.calls).toHaveLength(1);
    await service.stop();
  });

  it("says so in the log, once per held tick", async () => {
    mocks.governorHoldsRecovery.mockResolvedValue(true);
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("resource safeguard: skipping job recovery this tick"),
    );
    await service.stop();
  });

  it("does not hold when the governor is clear", async () => {
    // The control for both cases above.
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("skipping job recovery this tick"));
    await service.stop();
  });
});

describe("a delete that lands during the tick", () => {
  /** listJobs orders by updatedAt DESC, so this fixes who the sweep reaches first. */
  function touch(id: string, updatedAt: string): void {
    getDb().prepare("UPDATE jobs SET updatedAt = ? WHERE id = ?").run(updatedAt, id);
  }

  it("skips a job deleted earlier in the same tick, and finishes the rest of it", async () => {
    // The tick reads `listJobs()` once and then awaits its way down the list.
    // A delete landing anywhere in that window leaves a live Job object behind
    // it -- which is how a deleted job got announced two minutes later, and how
    // the store's upsert could have written it back (private-repo/1p/plans/job-stale-events/PLAN.md).
    seedJob("job-first", "completed");
    seedJob("job-second", "completed");
    seedRun("job-first", "run-1", "done", "First finished.");
    seedRun("job-second", "run-2", "done", "Second finished.");
    touch("job-first", "2026-09-15T10:00:01.000Z");
    touch("job-second", "2026-09-15T10:00:00.000Z");
    const calls: string[] = [];
    const deliver = vi.fn(async (params: { input: { data?: { jobId?: string } } }) => {
      const jobId = String(params.input.data?.jobId);
      calls.push(jobId);
      if (jobId === "job-first") {
        // The operator deletes the second job while the first is being announced.
        await deleteJob("job-second");
      }
      return { deliveryId: "d", status: "queued" as const };
    });
    const service = createOrchestrationService({ sessionInputDeliver: deliver as never });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    // Nothing was delivered for the deleted job, and nothing was written for it.
    expect(calls).toEqual(["job-first"]);
    expect(await getJob("job-second")).toBeNull();
    // The control: the live job in the same sweep got its announcement AND its
    // stamp, so "nothing for the deleted one" is about that job, not a tick
    // that gave up.
    expect((await getJob("job-first"))?.orchestrator?.completionNotifiedAt).toBeTruthy();
    expect(logger.error).not.toHaveBeenCalled();
    await service.stop();
  });

  it("does not write back a job deleted between its enqueue and its stamp", async () => {
    // The narrower window, and the one the store's upsert made dangerous: the
    // queue has already taken the announcement when the delete lands, and the
    // sweep's next act is `saveJob` on the snapshot it is holding.
    seedJob("job-vanish", "completed");
    seedRun("job-vanish", "run-1", "done", "Done, then deleted.");
    const deliver = vi.fn(async () => {
      await deleteJob("job-vanish");
      return { deliveryId: "d", status: "queued" as const };
    });
    const service = createOrchestrationService({ sessionInputDeliver: deliver as never });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(FIRST_SWEEP_MS);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await getJob("job-vanish")).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();

    // And it stays gone across the next tick.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await getJob("job-vanish")).toBeNull();
    await service.stop();
  });
});
