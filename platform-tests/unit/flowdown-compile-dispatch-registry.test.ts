import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import type { Job } from "../../runtime/src/orchestration/types.js";
import {
  bindFlowdownCompilePlan,
  clearFlowdownCompileDispatches,
  getFlowdownCompileDispatch,
  refreshFlowdownCompileDispatches,
  releaseFlowdownCompileDispatch,
  reserveFlowdownCompileDispatch,
} from "../../runtime/src/flowdown/compile-dispatch-registry.js";

/**
 * The compile-dispatch table is the lane claim for a Flowdown build: one row per
 * (jobId, stage), holding the task that owns the lane and the plan hash that
 * seals it. Four of its six mutators had no test of their own, and each one is a
 * guard rather than a setter -- the DELETE is taskId-scoped, the plan bind is
 * first-writer-wins, and the clear returns its rows because the caller has
 * sessions to retire with them (#458). Written before the module moves to the
 * runtime, so the move has something to be behaviour-preserving AGAINST.
 */
let directory: string;

/**
 * A dispatch row cannot outlive its job: `flow_compile_dispatches.jobId` is a
 * foreign key, so the lanes are cleaned up with the job whether or not a caller
 * remembers to clear them.
 */
async function seedJob(id: string): Promise<void> {
  await saveJob({
    id,
    title: `Job ${id}`,
    description: "...",
    status: "running",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
  } as unknown as Job);
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "compile-dispatch-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  await seedJob("job-1");
  await seedJob("job-2");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function reserve(over: Partial<{ jobId: string; stage: "planner" | "compiler"; taskId: string; sourceHash: string; planHash: string }> = {}) {
  return reserveFlowdownCompileDispatch({
    jobId: over.jobId ?? "job-1",
    stage: over.stage ?? "compiler",
    taskId: over.taskId ?? "task-1",
    sourceHash: over.sourceHash ?? "src-aaa",
    ...(over.planHash === undefined ? {} : { planHash: over.planHash }),
  });
}

describe("reserving a compile lane", () => {
  it("is a claim, not an upsert: the second reserver is told who holds it", () => {
    const first = reserve({ taskId: "task-1" });
    expect(first.ok).toBe(true);

    const second = reserve({ taskId: "task-2" });
    expect(second.ok).toBe(false);
    // The point of the ON CONFLICT DO NOTHING: the loser learns the winner's
    // taskId rather than silently taking the lane over.
    expect(second.ok === false && second.existing.taskId).toBe("task-1");
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.taskId).toBe("task-1");
  });

  it("scopes the claim to the stage, so planner and compiler are separate lanes", () => {
    expect(reserve({ stage: "planner", taskId: "p1" }).ok).toBe(true);
    expect(reserve({ stage: "compiler", taskId: "c1" }).ok).toBe(true);
    expect(getFlowdownCompileDispatch("job-1", "planner")?.taskId).toBe("p1");
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.taskId).toBe("c1");
  });

  it("starts with no plan bound", () => {
    reserve();
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.planHash).toBeNull();
  });
});

describe("releasing a compile lane", () => {
  it("only the holder can release it", () => {
    reserve({ taskId: "task-1" });
    releaseFlowdownCompileDispatch("job-1", "compiler", "task-2");
    // A stale task retrying its own cleanup must not free the lane the current
    // holder is building in.
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.taskId).toBe("task-1");

    releaseFlowdownCompileDispatch("job-1", "compiler", "task-1");
    expect(getFlowdownCompileDispatch("job-1", "compiler")).toBeNull();
  });
});

describe("binding the plan", () => {
  it("is first-writer-wins, and a later bind does not move the seal", () => {
    reserve({ taskId: "task-1" });
    expect(bindFlowdownCompilePlan({ jobId: "job-1", taskId: "task-1", planHash: "plan-aaa" })?.planHash)
      .toBe("plan-aaa");
    expect(bindFlowdownCompilePlan({ jobId: "job-1", taskId: "task-1", planHash: "plan-bbb" })?.planHash)
      .toBe("plan-aaa");
  });

  it("refuses a task that does not hold the lane", () => {
    reserve({ taskId: "task-1" });
    expect(bindFlowdownCompilePlan({ jobId: "job-1", taskId: "task-2", planHash: "plan-bbb" })?.planHash)
      .toBeNull();
  });

  it("binds the compiler lane only, never the planner's", () => {
    reserve({ stage: "planner", taskId: "task-1" });
    // Same jobId and taskId, but the bind is hard-coded to stage 'compiler'
    // and there is no compiler row, so nothing is bound and nothing is created.
    expect(bindFlowdownCompilePlan({ jobId: "job-1", taskId: "task-1", planHash: "plan-aaa" }))
      .toBeNull();
    expect(getFlowdownCompileDispatch("job-1", "planner")?.planHash).toBeNull();
  });
});

describe("refreshing after the operator re-seals the source", () => {
  it("keeps the lane and the task but drops the plan seal", () => {
    reserve({ taskId: "task-1", sourceHash: "src-aaa" });
    bindFlowdownCompilePlan({ jobId: "job-1", taskId: "task-1", planHash: "plan-aaa" });

    refreshFlowdownCompileDispatches("job-1", "src-bbb");

    const after = getFlowdownCompileDispatch("job-1", "compiler");
    // The worker session survives the re-seal -- that is the whole point of a
    // refresh rather than a clear -- while the null planHash is what unlocks
    // plan.md for the amended decision.
    expect(after?.taskId).toBe("task-1");
    expect(after?.sourceHash).toBe("src-bbb");
    expect(after?.planHash).toBeNull();
  });

  it("refreshes every stage of the job at once", () => {
    reserve({ stage: "planner", taskId: "p1", sourceHash: "src-aaa" });
    reserve({ stage: "compiler", taskId: "c1", sourceHash: "src-aaa" });
    refreshFlowdownCompileDispatches("job-1", "src-bbb");
    expect(getFlowdownCompileDispatch("job-1", "planner")?.sourceHash).toBe("src-bbb");
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.sourceHash).toBe("src-bbb");
  });
});

describe("clearing a job's lanes", () => {
  it("returns what it cleared, because each row owns a task and a session", () => {
    reserve({ stage: "planner", taskId: "p1" });
    reserve({ stage: "compiler", taskId: "c1" });

    const cleared = clearFlowdownCompileDispatches("job-1");

    // A caller that only saw a row count could not retire the worker sessions,
    // and a session holding a reservation that no longer exists cannot accept
    // a build (#458).
    expect(cleared.map((row) => row.taskId).sort()).toEqual(["c1", "p1"]);
    expect(getFlowdownCompileDispatch("job-1", "planner")).toBeNull();
    expect(getFlowdownCompileDispatch("job-1", "compiler")).toBeNull();
  });

  it("leaves other jobs alone and returns an empty list for an unknown job", () => {
    reserve({ jobId: "job-1", taskId: "task-1" });
    expect(clearFlowdownCompileDispatches("job-2")).toEqual([]);
    expect(getFlowdownCompileDispatch("job-1", "compiler")?.taskId).toBe("task-1");
  });
});
