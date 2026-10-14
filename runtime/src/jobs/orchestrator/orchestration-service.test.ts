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
 *   - the cadence is 30 s, and `stop()` genuinely stops it.
 *   - the completion and cancellation turns drain EVEN WHEN the resource
 *     governor holds recovery: a held tick must not strand an operator
 *     notification, which is a different thing from a worker being reaped.
 *   - a throwing tick logs and keeps the interval alive; one bad sweep must
 *     not silently end the service for the life of the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  governorHoldsRecovery: vi.fn(async () => false),
  runDbMaintenance: vi.fn(async () => undefined),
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

import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { deleteJob, getJob } from "../store/jobs.js";
import { createOrchestrationService } from "./orchestrator.js";

const POLL_MS = 30_000;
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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.governorHoldsRecovery.mockResolvedValue(false);
  vi.useFakeTimers();
  setDbPathForTests(":memory:");
});

afterEach(async () => {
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

describe("the tick", () => {
  it("does not fire before the 30-second cadence, and fires on it", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(mocks.runDbMaintenance).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);
    expect(mocks.pollRunningSyncOperations).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("stops when told to", async () => {
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);

    await service.stop();
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(1);
  });

  it("survives a throwing sweep and keeps ticking", async () => {
    // One bad sweep must not silently end the service for the life of the
    // process -- the failure is logged and the next tick runs.
    mocks.runDbMaintenance.mockRejectedValueOnce(new Error("db busy"));
    const service = createOrchestrationService({});
    await service.start(ctx);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(logger.error).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(mocks.runDbMaintenance).toHaveBeenCalledTimes(2);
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
    await vi.advanceTimersByTimeAsync(POLL_MS);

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
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(deliver.calls).toHaveLength(1);
    expect(deliver.calls[0].input.type).toBe("job-cancelled");
    await service.stop();
  });

  it("says nothing about a job with no operator chat to address", async () => {
    seedJob("job-orphan", "completed", { createdBySession: null });
    const deliver = deliverSpy();
    const service = createOrchestrationService({ sessionInputDeliver: deliver.fn });

    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(POLL_MS);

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
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(deliver.calls).toHaveLength(1);
    await service.stop();
  });

  it("says so in the log, once per held tick", async () => {
    mocks.governorHoldsRecovery.mockResolvedValue(true);
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("resource safeguard: skipping job recovery this tick"),
    );
    await service.stop();
  });

  it("does not hold when the governor is clear", async () => {
    // The control for both cases above.
    const service = createOrchestrationService({});
    await service.start(ctx);
    await vi.advanceTimersByTimeAsync(POLL_MS);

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
    // the store's upsert could have written it back (planning/job-stale-events.md).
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
    await vi.advanceTimersByTimeAsync(POLL_MS);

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
    await vi.advanceTimersByTimeAsync(POLL_MS);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(await getJob("job-vanish")).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();

    // And it stays gone across the next tick.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await getJob("job-vanish")).toBeNull();
    await service.stop();
  });
});
