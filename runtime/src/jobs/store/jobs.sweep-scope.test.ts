import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { listActiveJobs, listJobsForOrchestratorSweep, saveJob } from "./jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "./store-test-support.js";

let directory: string | undefined;

beforeEach(() => {
  directory = makeTempStoreDir("jobs-sweep-scope");
  setDbPathForTests(path.join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  dropTempStore(directory);
  directory = undefined;
});

describe("targeted job queries for healthCheck and orchestrator sweep", () => {
  it("listActiveJobs returns only active jobs without scanning or counting settled history", async () => {
    for (let i = 0; i < 60; i++) {
      await saveJob(
        mkJob(`done-${i}`, {
          status: "completed",
          orchestrator: { completionNotifiedAt: "2026-12-01T00:00:00.000Z" },
        }),
      );
    }
    await saveJob(mkJob("active-1", { status: "active" }));
    await saveJob(mkJob("active-2", { status: "active" }));

    const active = await listActiveJobs();
    expect(active.map((j) => j.id).toSorted()).toEqual(["active-1", "active-2"]);
    // Deliberately skips attachJobCounts (unused by job.healthCheck).
    expect(active[0]?.counts).toBeUndefined();
  });

  it("listJobsForOrchestratorSweep includes active jobs and unnotified terminal jobs only", async () => {
    for (let i = 0; i < 50; i++) {
      await saveJob(
        mkJob(`settled-${i}`, {
          status: "completed",
          createdBySession: "agent:main:aa:op",
          orchestrator: { completionNotifiedAt: "2026-12-01T00:00:00.000Z" },
        }),
      );
    }
    await saveJob(mkJob("active-1", { status: "active" }));
    await saveJob(
      mkJob("pending-complete", {
        status: "completed",
        createdBySession: "agent:main:aa:op",
      }),
    );
    await saveJob(
      mkJob("pending-cancel", {
        status: "cancelled",
        createdBySession: "agent:main:aa:op",
      }),
    );

    const first = await listJobsForOrchestratorSweep();
    expect(first.map((j) => j.id).toSorted()).toEqual(["active-1", "pending-cancel", "pending-complete"]);

    // Marking the terminal jobs notified drops them from subsequent sweeps.
    await saveJob(
      mkJob("pending-complete", {
        status: "completed",
        createdBySession: "agent:main:aa:op",
        orchestrator: { completionNotifiedAt: "2026-12-01T01:00:00.000Z" },
      }),
    );
    await saveJob(
      mkJob("pending-cancel", {
        status: "cancelled",
        createdBySession: "agent:main:aa:op",
        orchestrator: { cancellationNotifiedAt: "2026-12-01T01:00:00.000Z" },
      }),
    );

    const second = await listJobsForOrchestratorSweep();
    expect(second.map((j) => j.id)).toEqual(["active-1"]);

    // Even direct SQL inserts (as in tests) invalidate the table fingerprint immediately.
    const now = new Date(Date.now() + 1_000).toISOString();
    getDb()
      .prepare(
        `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, createdBySession)
         VALUES ('direct-sql-done', 'job', 'desc', 'completed', ?, ?, 'agent:main:aa:op')`,
      )
      .run(now, now);

    const third = await listJobsForOrchestratorSweep();
    expect(third.map((j) => j.id).toSorted()).toEqual(["active-1", "direct-sql-done"]);
  });
});
