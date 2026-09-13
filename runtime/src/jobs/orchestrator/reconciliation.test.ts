/**
 * The reconciliation predicates .
 *
 * The orchestrator observes a reason to intervene on one tick and acts on it
 * on a later one. In between, a coordinator or worker may have got going by
 * itself. These predicates are the second look that stops the orchestrator
 * starting a second coordinator, or raising an operator alert, for a condition
 * that has already cleared. `resumeTriggerStillApplies` had partial coverage
 * through one taskless-run suite; `hasSupersedingWork` had none.
 */
import { describe, expect, it } from "vitest";
import type { Run, Task, TaskActivity, WorkerRun } from "../../orchestration/types.js";
import {
  hasInFlightTask,
  hasLiveWorker,
  hasProgressAfter,
  hasSupersedingWork,
  resumeTriggerStillApplies,
  type OrchestratorResumeTrigger,
} from "./reconciliation.js";

const T0 = "2026-08-01T00:00:00.000Z";
const LATER = "2026-08-01T01:00:00.000Z";

function task(over: Partial<Task> & { id: string; status: Task["status"] }): Task {
  return {
    jobId: "job-1",
    runId: "run-1",
    title: "t",
    description: "d",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: T0,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
    ...over,
  } as Task;
}

function run(over: Partial<Run> & { id: string; status: Run["status"] }): Run {
  return {
    jobId: "job-1",
    instruction: "go",
    createdAt: T0,
    tasks: [],
    dependsOn: [],
    order: 0,
    ...over,
  } as Run;
}

function activity(timestamp: string): TaskActivity {
  return {
    id: `a-${timestamp}`,
    jobId: "job-1",
    taskId: "task-1",
    kind: "log",
    agent: "worker",
    timestamp,
  } as TaskActivity;
}

describe("hasInFlightTask", () => {
  it("counts claimed and planning as in flight, and nothing else", () => {
    for (const status of ["claimed", "planning"] as const) {
      expect(hasInFlightTask([task({ id: "t", status })])).toBe(true);
    }
    for (const status of ["pending", "approved", "done", "failed", "dropped", "cancelled"] as const) {
      expect(hasInFlightTask([task({ id: "t", status })])).toBe(false);
    }
  });

  it("is false for an empty board", () => {
    expect(hasInFlightTask([])).toBe(false);
  });
});

function workerRun(status: WorkerRun["status"]): WorkerRun {
  return {
    id: `w-${status}`,
    jobId: "job-1",
    runId: "run-1",
    taskId: "task-1",
    agentId: "worker",
    workerSessionKey: `agent:worker:subagent:job-1-${status}`,
    spawnedAt: T0,
    status,
  };
}

describe("hasLiveWorker", () => {
  it("counts spawning and running, and no ended status", () => {
    for (const status of ["spawning", "running"] as const) {
      expect(hasLiveWorker([workerRun(status)])).toBe(true);
    }
    for (const status of ["done", "failed", "cancelled", "retired", "stale_unknown"] as const) {
      expect(hasLiveWorker([workerRun(status)])).toBe(false);
    }
    expect(hasLiveWorker([])).toBe(false);
  });
});

describe("hasProgressAfter", () => {
  it("says no when there is no instant to compare against", () => {
    expect(hasProgressAfter(undefined, [task({ id: "t", status: "pending" })], [activity(LATER)])).toBe(false);
  });

  it("says no when the instant cannot be parsed", () => {
    // Fail closed on a malformed stamp: claiming progress that did not happen
    // would cancel a nudge the job actually needs.
    expect(hasProgressAfter("not-a-date", [], [activity(LATER)])).toBe(false);
  });

  it("sees a task created, claimed or completed after the instant", () => {
    expect(hasProgressAfter(T0, [task({ id: "t", status: "pending", createdAt: LATER })], [])).toBe(true);
    expect(hasProgressAfter(T0, [task({ id: "t", status: "claimed", claimedAt: LATER })], [])).toBe(true);
    expect(hasProgressAfter(T0, [task({ id: "t", status: "done", completedAt: LATER })], [])).toBe(true);
  });

  it("sees a run created after the instant", () => {
    expect(hasProgressAfter(T0, [], [], [run({ id: "r", status: "pending", createdAt: LATER })])).toBe(true);
  });

  it("sees an activity logged after the instant", () => {
    expect(hasProgressAfter(T0, [], [activity(LATER)])).toBe(true);
  });

  it("ignores everything that happened at or before the instant", () => {
    expect(
      hasProgressAfter(
        LATER,
        [task({ id: "t", status: "done", createdAt: T0, completedAt: T0 })],
        [activity(T0)],
        [run({ id: "r", status: "done", createdAt: T0 })],
      ),
    ).toBe(false);
  });
});

describe("hasSupersedingWork", () => {
  it("is true while a task is in flight, whatever the clock says", () => {
    expect(hasSupersedingWork(LATER, [task({ id: "t", status: "claimed" })], [])).toBe(true);
  });

  it("is true when something progressed after the instant", () => {
    expect(hasSupersedingWork(T0, [task({ id: "t", status: "pending" })], [activity(LATER)])).toBe(true);
  });

  it("is false on a quiet board", () => {
    expect(hasSupersedingWork(LATER, [task({ id: "t", status: "pending" })], [activity(T0)])).toBe(false);
  });

  it("is true while a worker session is live, even on a terminal board (#722)", () => {
    // The task is done; the worker that finished it is still in its turn.
    // Attention raised over that must clear, exactly as it does for a claim.
    expect(hasSupersedingWork(LATER, [task({ id: "t", status: "done" })], [], [workerRun("running")])).toBe(true);
    expect(hasSupersedingWork(LATER, [task({ id: "t", status: "done" })], [], [workerRun("done")])).toBe(false);
  });

  it("does not consider runs: only tasks and activities supersede", () => {
    // The narrower signature is deliberate -- a new run is what several of the
    // triggers are ABOUT, so counting it as superseding work would cancel them.
    expect(hasSupersedingWork(T0, [], [])).toBe(false);
  });
});

describe("resumeTriggerStillApplies", () => {
  const base = {
    runs: [] as Run[],
    activities: [] as TaskActivity[],
    workerRuns: [] as WorkerRun[],
    now: Date.parse(LATER),
    idleThresholdMs: 60_000,
  };

  function applies(trigger: OrchestratorResumeTrigger, over: Partial<typeof base> & { tasks: Task[] }) {
    return resumeTriggerStillApplies({ trigger, ...base, ...over });
  }

  it("drops ANY trigger once a task is in flight", () => {
    // One rule ahead of all the others: something is already working, so
    // neither a second coordinator nor an operator alert is wanted.
    for (const trigger of [
      { kind: "task-reset", taskId: "task-1" },
      { kind: "unhandled-failure", taskId: "task-1" },
      { kind: "idle-tasks" },
      { kind: "pending-runs" },
      { kind: "stale-active-run", runId: "run-1" },
      { kind: "taskless-active-run", runId: "run-1" },
    ] as OrchestratorResumeTrigger[]) {
      expect(applies(trigger, { tasks: [task({ id: "task-1", status: "claimed" })] })).toBe(false);
    }
  });

  it("drops ANY trigger while a live worker row is handed in, even on a terminal board (#722)", () => {
    // The reported case: every task terminal, so stale-active-run fires, and a
    // worker still running on its final task. The trigger must not survive.
    const tasks = [task({ id: "task-1", status: "done" })];
    const runs = [run({ id: "run-1", status: "active" })];
    for (const trigger of [
      { kind: "task-reset", taskId: "task-1" },
      { kind: "unhandled-failure", taskId: "task-1" },
      { kind: "idle-tasks" },
      { kind: "pending-runs" },
      { kind: "stale-active-run", runId: "run-1" },
      { kind: "taskless-active-run", runId: "run-1" },
    ] as OrchestratorResumeTrigger[]) {
      expect(applies(trigger, { tasks, runs, workerRuns: [workerRun("running")] })).toBe(false);
    }
    // Control: the same board with the worker ended keeps the trigger that fits it.
    expect(
      applies({ kind: "stale-active-run", runId: "run-1" }, { tasks, runs, workerRuns: [workerRun("done")] }),
    ).toBe(true);
  });

  it("keeps a task-reset trigger while the task is runnable again", () => {
    for (const status of ["pending", "approved"] as const) {
      expect(applies({ kind: "task-reset", taskId: "task-1" }, { tasks: [task({ id: "task-1", status })] })).toBe(true);
    }
    expect(applies({ kind: "task-reset", taskId: "task-1" }, { tasks: [task({ id: "task-1", status: "done" })] })).toBe(
      false,
    );
    expect(applies({ kind: "task-reset", taskId: "gone" }, { tasks: [] })).toBe(false);
  });

  it("keeps an unhandled-failure trigger only while that task is still failed", () => {
    expect(
      applies({ kind: "unhandled-failure", taskId: "task-1" }, { tasks: [task({ id: "task-1", status: "failed" })] }),
    ).toBe(true);
    expect(
      applies({ kind: "unhandled-failure", taskId: "task-1" }, { tasks: [task({ id: "task-1", status: "pending" })] }),
    ).toBe(false);
  });

  it("keeps an idle-tasks trigger only while runnable work sat still past the threshold", () => {
    const tasks = [task({ id: "task-1", status: "pending" })];
    expect(applies({ kind: "idle-tasks" }, { tasks })).toBe(true);
    expect(applies({ kind: "idle-tasks" }, { tasks, activities: [activity(LATER)] })).toBe(false);
    expect(applies({ kind: "idle-tasks" }, { tasks: [task({ id: "task-1", status: "done" })] })).toBe(false);
  });

  it("keeps a pending-runs trigger only while nothing is active", () => {
    expect(applies({ kind: "pending-runs" }, { tasks: [], runs: [run({ id: "r", status: "pending" })] })).toBe(true);
    expect(
      applies(
        { kind: "pending-runs" },
        { tasks: [], runs: [run({ id: "r", status: "pending" }), run({ id: "r2", status: "active" })] },
      ),
    ).toBe(false);
  });

  it("keeps a stale-active-run trigger only while every one of its tasks is terminal", () => {
    const runs = [run({ id: "run-1", status: "active" })];
    expect(
      applies(
        { kind: "stale-active-run", runId: "run-1" },
        { tasks: [task({ id: "t1", status: "done" }), task({ id: "t2", status: "failed" })], runs },
      ),
    ).toBe(true);
    expect(
      applies(
        { kind: "stale-active-run", runId: "run-1" },
        { tasks: [task({ id: "t1", status: "done" }), task({ id: "t2", status: "pending" })], runs },
      ),
    ).toBe(false);
    // A run with NO tasks is deliberately not this trigger's business.
    expect(applies({ kind: "stale-active-run", runId: "run-1" }, { tasks: [], runs })).toBe(false);
    expect(
      applies(
        { kind: "stale-active-run", runId: "run-1" },
        { tasks: [], runs: [run({ id: "run-1", status: "done" })] },
      ),
    ).toBe(false);
  });

  it("keeps a taskless-active-run trigger only while the run still has no tasks", () => {
    const runs = [run({ id: "run-1", status: "active" })];
    expect(applies({ kind: "taskless-active-run", runId: "run-1" }, { tasks: [], runs })).toBe(true);
    // Any task on the board means the coordinator got going after the trigger
    // was observed, so the nudge is obsolete.
    expect(
      applies(
        { kind: "taskless-active-run", runId: "run-1" },
        { tasks: [task({ id: "t1", status: "pending" })], runs },
      ),
    ).toBe(false);
    // A task in ANOTHER run does not clear it.
    expect(
      applies(
        { kind: "taskless-active-run", runId: "run-1" },
        { tasks: [task({ id: "t1", status: "pending", runId: "run-2" })], runs },
      ),
    ).toBe(true);
  });
});
