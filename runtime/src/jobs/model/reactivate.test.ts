// Coverage for the "revise after completion without a new run" lifecycle.
// reactivateJobIfNeeded re-opens a finished/parked job so a follow-up task can
// continue it in the SAME run: status -> active, stale operator-attention flags
// cleared, and the resume budget reset so the orchestrator will actually resume
// the coordinator.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Job, Run } from "../../orchestration/types.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { getJob, saveJob } from "../store/jobs.js";
import { appendJobRunId, insertRun } from "../store/runs.js";
import { reactivateJobIfNeeded } from "./reactivate.js";

function mkJob(over: Partial<Job> = {}): Job {
  return {
    id: "job-react-test",
    title: "T",
    description: "d",
    status: "completed",
    createdAt: "2026-06-24T00:00:00.000Z",
    updatedAt: "2026-06-24T00:00:00.000Z",
    workspaces: [],
    // team is only JSON-serialised by saveJob; a minimal stub is enough here.
    team: { coordinator: { agentId: "coordinator" }, members: [], config: {} } as unknown as Job["team"],
    runs: [],
    ...over,
  };
}

let tmpDir: string;
beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "reactivate-job-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});
afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("reactivateJobIfNeeded", () => {
  it("re-opens a completed job: active, attention cleared, resume budget reset", async () => {
    await saveJob(
      mkJob({
        status: "completed",
        orchestrator: {
          needsOperatorAt: "2026-06-23T13:32:00.000Z",
          needsOperatorReason: "Operator is steering...",
          bailedOutAt: "2026-06-23T13:00:00.000Z",
          resumeAttempts: 3,
          completionNotifiedAt: "2026-06-23T13:33:00.000Z",
          lastResumedAt: "2026-06-23T12:00:00.000Z",
        } as NonNullable<Job["orchestrator"]>,
      }),
    );

    const job = (await getJob("job-react-test"))!;
    await reactivateJobIfNeeded(job);

    const after = (await getJob("job-react-test"))!;
    expect(after.status).toBe("active");
    expect(after.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(after.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(after.orchestrator?.bailedOutAt).toBeUndefined();
    expect(after.orchestrator?.resumeAttempts).toBe(0);
    // The terminal-notification stamp MUST be cleared: the reopened job starts a
    // fresh lifecycle and has to be able to announce its next completion. This
    // assertion previously expected the opposite, treating the field as merely
    // "unrelated" -- but keeping it silently suppressed the second callback.
    // Observed live on job 9599bdc9, 2026-08-13: completed and notified at
    // 10:59:07Z, resumed, completed again at 11:20:22Z, and the operator was
    // never told, because the stale stamp made queueJobCompletionTurn skip.
    expect(after.orchestrator?.completionNotifiedAt).toBeUndefined();
    // Genuinely unrelated orchestrator fields still survive.
    expect(after.orchestrator?.lastResumedAt).toBe("2026-06-23T12:00:00.000Z");
  });

  it("is a no-op for an already-active job (does not touch its flags)", async () => {
    await saveJob(
      mkJob({
        status: "active",
        orchestrator: { needsOperatorAt: "2026-06-23T13:32:00.000Z" } as NonNullable<Job["orchestrator"]>,
      }),
    );

    const job = (await getJob("job-react-test"))!;
    await reactivateJobIfNeeded(job);

    const after = (await getJob("job-react-test"))!;
    expect(after.status).toBe("active");
    expect(after.orchestrator?.needsOperatorAt).toBe("2026-06-23T13:32:00.000Z");
  });

  it("preserves a run appended after the completed job snapshot was read", async () => {
    await saveJob(mkJob({ runs: ["run-original"] }));
    const staleJob = (await getJob("job-react-test"))!;
    const followUp: Run = {
      id: "run-follow-up",
      jobId: staleJob.id,
      instruction: "Follow-up work",
      createdAt: "2026-06-24T01:00:00.000Z",
      status: "active",
      tasks: [],
      dependsOn: [],
      order: 1,
    };

    await insertRun(followUp);
    await appendJobRunId(staleJob.id, followUp.id);
    expect((await getJob(staleJob.id))?.runs).toEqual(["run-original", followUp.id]);

    await reactivateJobIfNeeded(staleJob, followUp.createdAt);

    const after = await getJob(staleJob.id);
    expect(after?.status).toBe("active");
    expect(after?.runs).toEqual(["run-original", followUp.id]);
  });
});
