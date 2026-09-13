import type { Run, Task, TaskActivity, WorkerRun } from "../../orchestration/types.js";

const IN_FLIGHT_TASK_STATUSES = new Set<Task["status"]>(["claimed", "planning"]);
/**
 * A worker the ledger still shows as spawning or running. The task board
 * alone under-reports live work: a worker that called task_complete and is
 * still finishing its turn has a terminal task and a running session, and
 * that is exactly the shape that raised "awaiting operator action" over an
 * active worker (#722). Callers hand in rows they have already judged live
 * (`live-work.ts`), so a stale row that never got its ending hook cannot
 * hold a job open on its own.
 */
const LIVE_WORKER_STATUSES = new Set<WorkerRun["status"]>(["spawning", "running"]);
const RUNNABLE_TASK_STATUSES = new Set<Task["status"]>(["pending", "approved"]);
const TERMINAL_TASK_STATUSES = new Set<Task["status"]>(["done", "failed", "dropped", "cancelled"]);

export type OrchestratorResumeTrigger =
  | { kind: "task-reset"; taskId: string }
  | { kind: "unhandled-failure"; taskId: string }
  | { kind: "idle-tasks" }
  | { kind: "pending-runs" }
  | { kind: "stale-active-run"; runId: string }
  | { kind: "taskless-active-run"; runId: string };

export function hasInFlightTask(tasks: Task[]): boolean {
  return tasks.some((task) => IN_FLIGHT_TASK_STATUSES.has(task.status));
}

export function hasLiveWorker(workerRuns: WorkerRun[]): boolean {
  return workerRuns.some((worker) => LIVE_WORKER_STATUSES.has(worker.status));
}

export function hasProgressAfter(
  since: string | undefined,
  tasks: Task[],
  activities: TaskActivity[],
  runs: Run[] = [],
): boolean {
  if (!since) {
    return false;
  }
  const sinceMs = new Date(since).getTime();
  if (!Number.isFinite(sinceMs)) {
    return false;
  }

  if (
    tasks.some((task) => {
      const timestamps = [task.createdAt, task.claimedAt, task.completedAt];
      return timestamps.some((timestamp) => timestamp && new Date(timestamp).getTime() > sinceMs);
    })
  ) {
    return true;
  }

  if (runs.some((run) => new Date(run.createdAt).getTime() > sinceMs)) {
    return true;
  }

  return activities.some((activity) => new Date(activity.timestamp).getTime() > sinceMs);
}

export function hasSupersedingWork(
  since: string | undefined,
  tasks: Task[],
  activities: TaskActivity[],
  workerRuns: WorkerRun[] = [],
): boolean {
  return hasInFlightTask(tasks) || hasLiveWorker(workerRuns) || hasProgressAfter(since, tasks, activities);
}

export function resumeTriggerStillApplies(params: {
  trigger: OrchestratorResumeTrigger;
  tasks: Task[];
  runs: Run[];
  activities: TaskActivity[];
  now: number;
  idleThresholdMs: number;
  /** Worker ledger rows already judged live; see `live-work.ts`. */
  workerRuns?: WorkerRun[];
}): boolean {
  const { trigger, tasks, runs, activities, now, idleThresholdMs, workerRuns = [] } = params;

  // A coordinator or worker has started doing useful work since the trigger
  // was observed. Do not start another coordinator or raise an attention alert.
  if (hasInFlightTask(tasks) || hasLiveWorker(workerRuns)) {
    return false;
  }

  switch (trigger.kind) {
    case "task-reset": {
      const task = tasks.find((entry) => entry.id === trigger.taskId);
      return Boolean(task && RUNNABLE_TASK_STATUSES.has(task.status));
    }
    case "unhandled-failure":
      return tasks.some((task) => task.id === trigger.taskId && task.status === "failed");
    case "idle-tasks": {
      const hasRunnableTask = tasks.some((task) => RUNNABLE_TASK_STATUSES.has(task.status));
      if (!hasRunnableTask) {
        return false;
      }
      return !activities.some((activity) => now - new Date(activity.timestamp).getTime() < idleThresholdMs);
    }
    case "pending-runs":
      return runs.some((run) => run.status === "pending") && !runs.some((run) => run.status === "active");
    case "stale-active-run": {
      const run = runs.find((entry) => entry.id === trigger.runId);
      if (run?.status !== "active") {
        return false;
      }
      const runTasks = tasks.filter((task) => task.runId === trigger.runId);
      return runTasks.length > 0 && runTasks.every((task) => TERMINAL_TASK_STATUSES.has(task.status));
    }
    // The counterpart to stale-active-run, which deliberately ignores a run
    // with no tasks at all. Any task now on the board means the coordinator
    // got going after the trigger was observed, so the nudge is obsolete.
    case "taskless-active-run": {
      const run = runs.find((entry) => entry.id === trigger.runId);
      if (run?.status !== "active") {
        return false;
      }
      return !tasks.some((task) => task.runId === trigger.runId);
    }
  }
}
