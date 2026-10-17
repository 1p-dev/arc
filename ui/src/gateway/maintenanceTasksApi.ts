import type { GatewayClient } from "./client";

/**
 * The runtime's maintenance tasks, for Admin > Installation > Background Tasks
 * (#69). The shapes are a copy of the wire contract in
 * runtime/src/gateway/maintenance-tasks.ts, which the UI cannot import; the
 * page's test holds the vocabularies below to that file, so a status or a
 * refusal added there fails here until it is added too.
 *
 * Every time is wall-clock milliseconds on the RUNTIME's clock. `generatedAt`
 * says what that clock read when the answer was made, so the page can age the
 * times on its own clock between two answers.
 */

export const MAINTENANCE_TASKS_LIST_METHOD = "maintenance.tasks.list";
export const MAINTENANCE_TASKS_PAUSE_METHOD = "maintenance.tasks.pause";
export const MAINTENANCE_TASKS_RESUME_METHOD = "maintenance.tasks.resume";
export const MAINTENANCE_TASKS_RUN_NOW_METHOD = "maintenance.tasks.runNow";

export const MAINTENANCE_TASK_STATUSES = ["paused", "running-long", "running", "waiting"] as const;
export type MaintenanceTaskStatus = (typeof MAINTENANCE_TASK_STATUSES)[number];

export const MAINTENANCE_TASK_REFUSALS = [
  "unknown_task",
  "not_pausable",
  "already_paused",
  "not_paused",
  "already_running",
  "already_queued",
  "scheduler_stopped",
] as const;
export type MaintenanceTaskRefusal = (typeof MAINTENANCE_TASK_REFUSALS)[number];

/** The reason the runtime gives when it has no scheduler reporting tasks. */
export const MAINTENANCE_TASKS_UNAVAILABLE_REASON = "maintenance_tasks_unavailable";

export type MaintenanceTaskTimings = {
  runs: number;
  failures: number;
  totalMs: number;
  averageMs: number | null;
  longestMs: number | null;
  syncMs: number;
  longestSyncMs: number | null;
};

export type MaintenanceTask = {
  name: string;
  label: string;
  description: string;
  intervalMs: number;
  pausable: boolean;
  status: MaintenanceTaskStatus;
  pausedAt: number | null;
  runningSince: number | null;
  runningLong: boolean;
  runNowRequestedAt: number | null;
  nextDueAt: number | null;
  lastRun: { startedAt: number; durationMs: number; result: "ok" | "failed" } | null;
  lastFailure: { at: number; message: string } | null;
  thisHour: MaintenanceTaskTimings;
  sinceStart: MaintenanceTaskTimings;
};

export type MaintenanceSchedulerWindowSummary = {
  windowMs: number;
  runs: number;
  failures: number;
  totalMs: number;
  syncMs: number;
  syncShare: number | null;
};

export type MaintenanceTasksList = {
  startedAt: number;
  hourStartedAt: number;
  stopped: boolean;
  generatedAt: number;
  tasks: MaintenanceTask[];
  summary: {
    thisHour: MaintenanceSchedulerWindowSummary;
    sinceStart: MaintenanceSchedulerWindowSummary;
    tasks: number;
    running: number;
    runningLong: number;
    paused: number;
  };
};

export type MaintenanceTaskAction = "pause" | "resume" | "runNow";

const ACTION_METHODS: Record<MaintenanceTaskAction, string> = {
  pause: MAINTENANCE_TASKS_PAUSE_METHOD,
  resume: MAINTENANCE_TASKS_RESUME_METHOD,
  runNow: MAINTENANCE_TASKS_RUN_NOW_METHOD,
};

/**
 * A `maintenance.tasks.*` call the runtime answered with a refusal. `reason`
 * is the runtime's code (a `MaintenanceTaskRefusal`, the unavailable reason,
 * or `invalid_name`), so the page decides on it and never on the sentence.
 */
export class MaintenanceTasksError extends Error {
  readonly reason: string | null;
  /** The task as it now stands, when the runtime sent it with the refusal. */
  readonly task: MaintenanceTask | null;

  constructor(message: string, reason: string | null, task: MaintenanceTask | null) {
    super(message);
    this.name = "MaintenanceTasksError";
    this.reason = reason;
    this.task = task;
  }

  get unavailable(): boolean {
    return this.reason === MAINTENANCE_TASKS_UNAVAILABLE_REASON;
  }
}

type Reply = Awaited<ReturnType<GatewayClient["request"]>>;

function refusal(reply: Reply, fallback: string): MaintenanceTasksError {
  const details = reply.error?.details as { reason?: unknown; task?: unknown } | undefined;
  const reason = typeof details?.reason === "string" ? details.reason : null;
  const task = details?.task && typeof details.task === "object" ? (details.task as MaintenanceTask) : null;
  return new MaintenanceTasksError(reply.error?.message || fallback, reason, task);
}

export async function listMaintenanceTasks(gateway: GatewayClient): Promise<MaintenanceTasksList> {
  const reply = await gateway.request(MAINTENANCE_TASKS_LIST_METHOD, {});
  if (!reply.ok || !reply.payload) {
    throw refusal(reply, "The background tasks could not be loaded.");
  }
  return reply.payload as MaintenanceTasksList;
}

/** Pause, resume or run one task now. Resolves with the task as it now stands. */
export async function controlMaintenanceTask(
  gateway: GatewayClient,
  action: MaintenanceTaskAction,
  name: string,
): Promise<MaintenanceTask> {
  const reply = await gateway.request(ACTION_METHODS[action], { name });
  const task = (reply.payload as { task?: MaintenanceTask } | undefined)?.task;
  if (!reply.ok || !task) {
    throw refusal(reply, "The task could not be changed.");
  }
  return task;
}
