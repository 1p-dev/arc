/**
 * Undoing a job cancellation . 102 lines, no test of any kind
 * until chunk 19 moved it, and it is the single place that
 * reverses a cancellation -- so `job_resume`, the RPC surface and any future
 * caller cannot drift into subtly different revivals.
 *
 * Cancelling is a pause, not a demolition: nothing is deleted, so a cancelled
 * job can be picked back up. What is pinned is each restored status and, more
 * importantly, what is NOT restored: `done`, `failed` and `dropped` describe
 * what actually happened and are not the cancellation's doing, so reviving
 * them would redo finished work or resurrect real failures.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { listRuns } from "../store/runs.js";
import { listTasks } from "../store/tasks.js";
import { recordWorkerSpawn } from "../store/worker-ledger.js";
import { reviveCancelledJobWork } from "./job-revive.js";

const JOB = "job-revive";

function seedJob(): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
       VALUES (?, 'job', 'desc', 'cancelled', ?, ?)`,
    )
    .run(JOB, now, now);
}

function seedRun(
  id: string,
  status: string,
  createdAt: string,
  over: { summary?: string; coordinatorSessionKey?: string } = {},
): void {
  getDb()
    .prepare(
      `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", summary, coordinatorSessionKey)
       VALUES (?, ?, 'go', ?, ?, 0, ?, ?)`,
    )
    .run(id, JOB, createdAt, status, over.summary ?? null, over.coordinatorSessionKey ?? null);
}

function seedTask(
  id: string,
  runId: string,
  status: string,
  over: { result?: string; completedAt?: string } = {},
): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, createdBy, createdAt, completedAt, result)
       VALUES (?, ?, ?, 't', 'd', ?, 'coordinator', ?, ?, ?)`,
    )
    .run(id, JOB, runId, status, now, over.completedAt ?? null, over.result ?? null);
}

beforeEach(() => {
  setDbPathForTests(":memory:");
  seedJob();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("reviveCancelledJobWork", () => {
  it("returns the newest cancelled run to active so the coordinator keeps its context", async () => {
    seedRun("run-old", "cancelled", "2026-08-01T00:00:00.000Z");
    seedRun("run-new", "cancelled", "2026-08-02T00:00:00.000Z", {
      coordinatorSessionKey: "agent:coordinator:job-revive:run-new",
    });

    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "operator resumed" });

    expect(summary.runsRevived).toBe(2);
    expect(summary.activeRunId).toBe("run-new");
    const runs = await listRuns(JOB);
    expect(runs.find((r) => r.id === "run-new")?.status).toBe("active");
    // Older runs queue behind it rather than racing it with a second
    // coordinator: one active run per job is what the lane discipline expects.
    expect(runs.find((r) => r.id === "run-old")?.status).toBe("pending");
  });

  it("never introduces a SECOND active run when one somehow survived", async () => {
    seedRun("run-live", "active", "2026-08-01T00:00:00.000Z");
    seedRun("run-cancelled", "cancelled", "2026-08-02T00:00:00.000Z");

    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect(summary.activeRunId).toBeUndefined();
    const runs = await listRuns(JOB);
    expect(runs.find((r) => r.id === "run-cancelled")?.status).toBe("pending");
    expect(runs.filter((r) => r.status === "active")).toHaveLength(1);
  });

  it("drops the cancellation epitaph so a live run does not report itself cancelled", async () => {
    seedRun("run-1", "cancelled", "2026-08-01T00:00:00.000Z", {
      summary: "Cancelled: operator stopped it",
    });
    await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect((await listRuns(JOB))[0]!.summary).toBeUndefined();
  });

  it("keeps a summary that is not a cancellation epitaph", async () => {
    // The control for the case above: only the epitaph is dropped.
    seedRun("run-1", "cancelled", "2026-08-01T00:00:00.000Z", {
      summary: "Shipped three of five stages",
    });
    await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect((await listRuns(JOB))[0]!.summary).toBe("Shipped three of five stages");
  });

  it("returns cancelled tasks to pending, clearing the completion stamp and result", async () => {
    seedRun("run-1", "cancelled", "2026-08-01T00:00:00.000Z");
    seedTask("task-1", "run-1", "cancelled", {
      completedAt: "2026-08-01T01:00:00.000Z",
      result: "Cancelled: operator stopped it",
    });

    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect(summary.tasksRevived).toBe(1);
    const task = (await listTasks(JOB))[0]!;
    expect(task.status).toBe("pending");
    expect(task.completedAt).toBeUndefined();
    expect(task.result).toBeUndefined();
  });

  it("sends an approved-then-cancelled task back for approval rather than assuming consent", async () => {
    // `pending`, not `approved`: the approval predates the cancellation, so it
    // asks again. Failing safe is the point.
    seedRun("run-1", "cancelled", "2026-08-01T00:00:00.000Z");
    seedTask("task-approved", "run-1", "cancelled");
    await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect((await listTasks(JOB))[0]!.status).toBe("pending");
  });

  it("leaves work that ended on its own outcome completely alone", async () => {
    seedRun("run-done", "done", "2026-08-01T00:00:00.000Z");
    seedRun("run-failed", "failed", "2026-08-02T00:00:00.000Z");
    seedTask("task-done", "run-done", "done", { result: "shipped" });
    seedTask("task-failed", "run-done", "failed", { result: "blew up" });
    seedTask("task-dropped", "run-done", "dropped");

    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect(summary).toMatchObject({ runsRevived: 0, tasksRevived: 0, activeRunId: undefined });
    const statuses = (await listTasks(JOB)).map((t) => t.status).toSorted();
    expect(statuses).toEqual(["done", "dropped", "failed"]);
    expect((await listRuns(JOB)).map((r) => r.status).toSorted()).toEqual(["done", "failed"]);
  });

  it("revives the worker rows and reports their sessions", async () => {
    seedRun("run-1", "cancelled", "2026-08-01T00:00:00.000Z");
    seedTask("task-1", "run-1", "cancelled");
    recordWorkerSpawn({
      jobId: JOB,
      runId: "run-1",
      taskId: "task-1",
      agentId: "worker",
      workerSessionKey: "agent:worker:job-revive:task-1",
    } as never);
    getDb()
      .prepare(`UPDATE job_worker_runs SET status = 'cancelled' WHERE jobId = ?`)
      .run(JOB);

    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });

    expect(summary.workersRevived).toBe(1);
    expect(summary.workerSessionKeys).toEqual(["agent:worker:job-revive:task-1"]);
  });

  it("is a no-op on a job with nothing cancelled", async () => {
    const summary = await reviveCancelledJobWork({ jobId: JOB, reason: "resume" });
    expect(summary).toEqual({
      runsRevived: 0,
      tasksRevived: 0,
      workersRevived: 0,
      activeRunId: undefined,
      workerSessionKeys: [],
    });
  });
});
