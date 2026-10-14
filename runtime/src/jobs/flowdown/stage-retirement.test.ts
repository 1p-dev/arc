/**
 * #458, third occurrence: a Flowdown re-seal clears the compile stage, and the
 * worker that held it can never accept a build again. The coordinator resumed
 * it anyway, it redid the whole compile, and `flow_build` refused the lot with
 * `flowdown_build_stage_unreserved`.
 *
 * The retirement used to be written as `cancelled`, which is the SAME status an
 * operator's `job_cancel` writes -- and `job_resume` exists precisely to revive
 * those. So the ledger could not tell "paused, please resume me" from "gone,
 * never resume me", and a cancel/resume cycle would hand back a phantom worker
 * holding a reservation that no longer exists.
 *
 * `retired` separates them. These tests pin both halves: the generic pause must
 * stay revivable, and the superseded stage must not.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  getWorkerRunBySession,
  isWorkerTerminal,
  listWorkerRuns,
  markWorkerTerminal,
  recordWorkerSpawn,
  reviveCancelledWorkerRuns,
} from "../store/worker-ledger.js";
import { retireClearedFlowdownStages } from "./workflow-replacement.js";

const JOB = "job-458";
const RUN = "run-458";
const PAUSED = "agent:flowdown-compiler:paused";
const SUPERSEDED = "agent:flowdown-compiler:superseded";

function spawn(workerSessionKey: string, taskId: string): void {
  recordWorkerSpawn({
    jobId: JOB,
    runId: RUN,
    taskId,
    agentId: "flowdown-compiler",
    workerSessionKey,
  });
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("#458 superseded compile stages are retired, not cancelled", () => {
  it("treats a retired worker as terminal", () => {
    expect(isWorkerTerminal("retired")).toBe(true);
  });

  it("revives an operator pause but never a superseded stage", () => {
    spawn(PAUSED, "task-paused");
    spawn(SUPERSEDED, "task-superseded");

    // What job_cancel writes: a pause the operator can undo.
    markWorkerTerminal({ workerSessionKey: PAUSED, status: "cancelled", error: "Cancelled: operator" });
    // What a Flowdown re-seal writes: the stage reservation is gone for good.
    markWorkerTerminal({
      workerSessionKey: SUPERSEDED,
      status: "retired",
      error: "the Flowdown compiler stage this session held was cleared when the job's workflow was re-sealed",
    });

    const revived = reviveCancelledWorkerRuns({ jobId: JOB });

    expect(revived.workerSessionKeys).toEqual([PAUSED]);
    expect(getWorkerRunBySession(PAUSED)?.status).toBe("running");
    expect(getWorkerRunBySession(SUPERSEDED)?.status).toBe("retired");
  });

  it("retires the worker whose stage a re-seal cleared", async () => {
    spawn(SUPERSEDED, "task-superseded");

    await retireClearedFlowdownStages(JOB, [
      {
        jobId: JOB,
        stage: "compiler",
        taskId: "task-superseded",
        sourceHash: "a".repeat(64),
        planHash: null,
        reservedAt: 1,
      },
    ]);

    // `cancelled` here would be revivable, and the revive test above shows what
    // that costs: the session comes back holding a reservation that is gone.
    expect(getWorkerRunBySession(SUPERSEDED)?.status).toBe("retired");
    expect(getWorkerRunBySession(SUPERSEDED)?.error).toContain("re-sealed");
  });

  it("keeps the retired row out of the live worker list, with its reason intact", () => {
    spawn(SUPERSEDED, "task-superseded");
    markWorkerTerminal({
      workerSessionKey: SUPERSEDED,
      status: "retired",
      error: "dispatch a fresh stage rather than resuming this session",
    });

    expect(listWorkerRuns({ jobId: JOB })).toEqual([]);
    const terminal = listWorkerRuns({ jobId: JOB, includeTerminal: true });
    expect(terminal).toHaveLength(1);
    expect(terminal[0].status).toBe("retired");
    expect(terminal[0].error).toContain("dispatch a fresh stage");
  });
});
