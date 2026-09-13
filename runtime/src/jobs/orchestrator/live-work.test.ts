/**
 * The liveness judgement every operator escalation now asks first (#722).
 *
 * Pure inputs: the ledger rows, the runs, the tasks and an injected clock, so
 * each signal is proved at its own boundary rather than by ageing a job.
 */
import { describe, expect, it } from "vitest";
import type { Run, Task, WorkerRun } from "../../orchestration/types.js";
import { detectLiveWork, hasLiveCoordinator, isWorkerRunLive, listLiveWorkerRuns } from "./live-work.js";
import { WORKER_LIVENESS_MS } from "./timings.js";

const NOW = Date.parse("2026-09-10T13:39:55.000Z");
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const MIN = 60_000;

function worker(over: Partial<WorkerRun> & { status: WorkerRun["status"] }): WorkerRun {
  return {
    id: "worker-a40798d9",
    jobId: "job-ceda36be",
    runId: "run-1",
    taskId: "task-390758c7",
    agentId: "coder",
    workerSessionKey: "agent:coder:subagent:job-ceda36be-worker",
    spawnedAt: iso(16 * MIN),
    ...over,
  };
}

function run(over: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    jobId: "job-ceda36be",
    instruction: "go",
    createdAt: iso(60 * MIN),
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: "agent:coordinator:subagent:job-ceda36be-run-1",
    ...over,
  };
}

function task(status: Task["status"]): Task {
  return {
    id: "task-390758c7",
    jobId: "job-ceda36be",
    runId: "run-1",
    title: "final task",
    description: "",
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: iso(30 * MIN),
  } as Task;
}

const silent = { now: () => NOW, transcriptAge: () => null };

describe("isWorkerRunLive", () => {
  it("is false for every ended status, whatever the clock says", () => {
    for (const status of ["done", "failed", "cancelled", "retired", "stale_unknown"] as const) {
      expect(isWorkerRunLive(worker({ status, lastSeenAt: iso(0) }), silent)).toBe(false);
    }
  });

  it("is true for a running worker whose transcript was written inside the liveness window", () => {
    const clock = { now: () => NOW, transcriptAge: () => WORKER_LIVENESS_MS - 1 };
    expect(isWorkerRunLive(worker({ status: "running" }), clock)).toBe(true);
  });

  it("is true for a running worker the ledger touched inside the window, with no transcript", () => {
    expect(isWorkerRunLive(worker({ status: "running", lastSeenAt: iso(MIN) }), silent)).toBe(true);
  });

  it("is true for a worker spawned moments ago, before it has a transcript or a touch", () => {
    expect(isWorkerRunLive(worker({ status: "spawning", spawnedAt: iso(10_000) }), silent)).toBe(true);
  });

  it("ages out: a running row nothing has touched for the window is not live", () => {
    // The ending hook can be missed (a restart mid-flight). A row like that
    // must not hold a job open for ever, so silence past the window is
    // read as gone.
    const stale = worker({ status: "running", lastSeenAt: iso(WORKER_LIVENESS_MS), spawnedAt: iso(16 * MIN) });
    expect(isWorkerRunLive(stale, silent)).toBe(false);
    expect(isWorkerRunLive(stale, { now: () => NOW, transcriptAge: () => WORKER_LIVENESS_MS })).toBe(false);
  });
});

describe("listLiveWorkerRuns", () => {
  it("keeps only the live rows from the ones handed in", () => {
    const live = worker({ id: "live", status: "running", lastSeenAt: iso(MIN) });
    const stale = worker({ id: "stale", status: "running", lastSeenAt: iso(20 * MIN) });
    const ended = worker({ id: "ended", status: "done", lastSeenAt: iso(0) });
    expect(listLiveWorkerRuns({ jobId: "job-ceda36be", workerRuns: [live, stale, ended] }, silent)).toEqual([live]);
  });
});

describe("hasLiveCoordinator", () => {
  it("is true only for an active run whose coordinator transcript is fresh", () => {
    const fresh = { now: () => NOW, transcriptAge: () => MIN };
    expect(hasLiveCoordinator([run()], fresh)).toBe(true);
    expect(hasLiveCoordinator([run({ status: "done" })], fresh)).toBe(false);
    expect(hasLiveCoordinator([run({ coordinatorSessionKey: undefined })], fresh)).toBe(false);
    expect(hasLiveCoordinator([run()], { now: () => NOW, transcriptAge: () => WORKER_LIVENESS_MS })).toBe(false);
    expect(hasLiveCoordinator([run()], silent)).toBe(false);
  });
});

describe("detectLiveWork", () => {
  const base = { jobId: "job-ceda36be", runs: [run()] };

  it("is not live on a quiet job: terminal task, no workers, silent coordinator", () => {
    expect(detectLiveWork({ ...base, tasks: [task("done")], workerRuns: [] }, silent)).toEqual({ live: false });
  });

  it("names a claimed or planning task first", () => {
    const seen = detectLiveWork({ ...base, tasks: [task("claimed")], workerRuns: [] }, silent);
    expect(seen.live && seen.reason).toContain("claimed or planning");
  });

  it("names the running worker when the task board is already terminal (#722 point 2)", () => {
    // The reported shape exactly: the worker's task is done, the worker's
    // session is still in its turn.
    const seen = detectLiveWork(
      { ...base, tasks: [task("done")], workerRuns: [worker({ status: "running", lastSeenAt: iso(MIN) })] },
      silent,
    );
    expect(seen.live && seen.reason).toBe("worker worker-a40798d9 is running on task task-390758c7");
  });

  it("names a coordinator mid-turn when nothing else is moving", () => {
    const seen = detectLiveWork(
      { ...base, tasks: [task("done")], workerRuns: [] },
      { now: () => NOW, transcriptAge: () => MIN },
    );
    expect(seen.live && seen.reason).toContain("coordinator transcript is fresh");
  });
});
