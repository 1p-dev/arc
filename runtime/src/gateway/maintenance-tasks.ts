/**
 * The operator's view of the gateway's maintenance tasks, and the controls on
 * them (#69): Admin > Installation > Background Tasks, through the
 * `maintenance.tasks.*` gateway methods.
 *
 * This file is the contract between three parties, and nothing else:
 *
 * - The maintenance scheduler (`maintenance-scheduler.ts`) implements
 *   `MaintenanceTasksControl`: it reports every task it runs as a
 *   `MaintenanceTaskView` and carries out Pause, Resume and Run now.
 * - The gateway methods (`server-methods/maintenance-tasks.ts`) take that
 *   control from the request context and answer with `MaintenanceTasksList`,
 *   which `buildMaintenanceTasksList` makes from the scheduler's snapshot, and
 *   with the refusal sentences `describeMaintenanceTaskRefusal` writes.
 * - The web UI copies the wire shapes (it cannot import runtime code), and its
 *   test pins the vocabularies below against this file.
 *
 * It imports nothing, so the UI's test can load it and so the gateway methods
 * cost no module graph.
 *
 * What the controls mean, which the scheduler has to honor:
 *
 * - **Pause** stops a task's scheduled runs until it is resumed or the gateway
 *   restarts, so nothing stays paused for good by being forgotten. Nothing about
 *   a pause is persisted, and an in-process restart starts every task unpaused.
 *   A run in flight cannot be pre-empted, so it finishes; nothing starts after
 *   it. A Run now still queued when the task is paused is dropped: the pause is
 *   the later request. A task declared not pausable (the channel health
 *   check: the channel probes run inside it, and the health every client is
 *   shown is the snapshot it keeps) is refused with `not_pausable`.
 * - **Resume** lets a paused task run on its schedule again. A run that fell due
 *   while it was paused is made once, at the next free turn of the queue, never
 *   replayed once per missed interval: the same coalescing as a run missed while
 *   the queue was busy.
 * - **Run now** queues one run of the task to start next, ahead of the other due
 *   tasks, when the queue is free. It never starts while another run holds the
 *   queue, and never in the tick it was asked for. A run past its time limit
 *   lets the others go ahead, so a Run now may start beside it, as any due task
 *   may. One rule keeps Run now from starving the schedule: right after a run
 *   that was a Run now, the earliest due task goes first, and a second Run now
 *   waits for it. Each Run now still runs, and it is told it was asked
 *   for, so a task that keeps its own minimum gap between runs (the database
 *   maintenance, the chat index cleanup) does the work rather than skipping it.
 *   It works on a paused task too, which runs once and stays paused, and on a
 *   task that is not pausable. A task with a run in flight is refused with
 *   `already_running`, since a task never overlaps itself, and that includes a
 *   run the previous scheduler left unfinished at an in-process restart. Its
 *   next scheduled run is due one interval after that run started, as after any
 *   run.
 *
 * Every time is wall-clock milliseconds since the epoch, and every duration is
 * milliseconds.
 */

export const MAINTENANCE_TASKS_LIST_METHOD = "maintenance.tasks.list";
export const MAINTENANCE_TASKS_PAUSE_METHOD = "maintenance.tasks.pause";
export const MAINTENANCE_TASKS_RESUME_METHOD = "maintenance.tasks.resume";
export const MAINTENANCE_TASKS_RUN_NOW_METHOD = "maintenance.tasks.runNow";

/**
 * The one word a task's row reports, highest precedence first. A pause is the
 * operator's own choice, so it wins the slot over anything the task is doing;
 * the row says separately when a paused task is still finishing a run
 * (`runningSince`, `runningLong`). See `maintenanceTaskStatus`.
 */
export const MAINTENANCE_TASK_STATUSES = ["paused", "running-long", "running", "waiting"] as const;
export type MaintenanceTaskStatus = (typeof MAINTENANCE_TASK_STATUSES)[number];

/** Why a control was refused. */
export const MAINTENANCE_TASK_REFUSALS = [
  /** No task has that name. */
  "unknown_task",
  /** Pause on a task declared not pausable. */
  "not_pausable",
  /** Pause on a task that is already paused. */
  "already_paused",
  /** Resume on a task that is not paused. */
  "not_paused",
  /** Run now on a task with a run in flight. */
  "already_running",
  /** Run now on a task whose Run now is already queued. */
  "already_queued",
  /** The scheduler has stopped: the gateway is shutting down or restarting. */
  "scheduler_stopped",
] as const;
export type MaintenanceTaskRefusal = (typeof MAINTENANCE_TASK_REFUSALS)[number];

/**
 * The reason a `maintenance.tasks.*` call answers when the gateway has no
 * scheduler reporting tasks: a gateway started without maintenance (the
 * minimal test gateway).
 */
export const MAINTENANCE_TASKS_UNAVAILABLE_REASON = "maintenance_tasks_unavailable";

/** The longest last-failure message a task carries, in the list and in every control's answer; a longer one is cut. */
export const MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS = 500;

/**
 * The raw counts the scheduler keeps per task and per window, the same fields
 * as the hourly `evt=maintenance_summary` line. `toMaintenanceTaskTimings`
 * turns them into what the list reports.
 */
export type MaintenanceTaskWindowCounts = {
  runs: number;
  failures: number;
  /** Total run time. */
  totalMs: number;
  /** The longest run. */
  maxMs: number;
  /** Total synchronous time: how long the task's runs held the event loop before their first await. */
  syncMs: number;
  /** The longest synchronous stretch of one run. */
  maxSyncMs: number;
};

/** One task's counts and timings over one window: this hour, or since the gateway started. */
export type MaintenanceTaskTimings = {
  runs: number;
  failures: number;
  totalMs: number;
  /** Null until the first run in the window. */
  averageMs: number | null;
  /** Null until the first run in the window. */
  longestMs: number | null;
  syncMs: number;
  /** The longest the task held the event loop in one run. Null until the first run in the window. */
  longestSyncMs: number | null;
};

/** The last run that finished. A run still in flight is `runningSince`, not this. */
export type MaintenanceTaskLastRun = {
  startedAt: number;
  durationMs: number;
  result: "ok" | "failed";
};

export type MaintenanceTaskLastFailure = {
  at: number;
  /** Redacted, and at most `MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS` characters. */
  message: string;
};

export type MaintenanceTaskView = {
  /** The internal name, unique on the scheduler: `media-cleanup`. The controls take it. */
  name: string;
  /** What the operator reads: "Media cleanup". */
  label: string;
  /** One line on what the task does. */
  description: string;
  /** How often it runs. */
  intervalMs: number;
  /** False for a task Pause is refused on; Run now still works on it. */
  pausable: boolean;
  status: MaintenanceTaskStatus;
  /** When the operator paused it, or null when it is not paused. */
  pausedAt: number | null;
  /** When the run in flight started, or null when none is. */
  runningSince: number | null;
  /** True while the run in flight is past its ceiling and has let the other tasks go ahead. */
  runningLong: boolean;
  /** When the operator asked for a Run now that has not started yet, or null. */
  runNowRequestedAt: number | null;
  /**
   * When the next scheduled run is due. Null while the task is paused, and
   * while a run is in flight past its ceiling (it is not due again until that
   * run finishes). A queued Run now goes ahead of it.
   */
  nextDueAt: number | null;
  lastRun: MaintenanceTaskLastRun | null;
  lastFailure: MaintenanceTaskLastFailure | null;
  /** Since `hourStartedAt`. */
  thisHour: MaintenanceTaskTimings;
  /** Since `startedAt`. */
  sinceStart: MaintenanceTaskTimings;
};

/** What the scheduler reports: every task, in its declaration order. */
export type MaintenanceTasksSnapshot = {
  /** When the scheduler started: the start of the `sinceStart` window. */
  startedAt: number;
  /** When the current hourly window started: the start of the `thisHour` window. */
  hourStartedAt: number;
  /** True once the scheduler has stopped; no control works then. */
  stopped: boolean;
  tasks: MaintenanceTaskView[];
};

/** The whole scheduler over one window, added up from its tasks. */
export type MaintenanceSchedulerWindowSummary = {
  /** How long the window has run so far. */
  windowMs: number;
  runs: number;
  failures: number;
  /** Total maintenance time. */
  totalMs: number;
  /** Total synchronous time, which is the part that held the event loop. */
  syncMs: number;
  /** `syncMs` as a share of `windowMs`, from 0 to 1. Null while the window is empty. */
  syncShare: number | null;
};

/**
 * Each task is counted once, by the status its row shows, so the counts add up
 * to the rows: a paused task still finishing a run is paused, not running.
 */
export type MaintenanceSchedulerSummary = {
  thisHour: MaintenanceSchedulerWindowSummary;
  sinceStart: MaintenanceSchedulerWindowSummary;
  tasks: number;
  /** Tasks whose status is `running` or `running-long`. */
  running: number;
  /** Tasks whose status is `running-long`: a part of `running`, never added to it. */
  runningLong: number;
  /** Tasks whose status is `paused`, including one still finishing a run. */
  paused: number;
};

/** The `maintenance.tasks.list` answer. */
export type MaintenanceTasksList = MaintenanceTasksSnapshot & {
  /** When this answer was made, so the UI can age `nextDueAt` and `runningSince` on its own clock. */
  generatedAt: number;
  summary: MaintenanceSchedulerSummary;
};

export type MaintenanceTaskControlResult =
  | { ok: true; task: MaintenanceTaskView }
  /** `task` is the task as it now stands, or null for `unknown_task`. */
  | { ok: false; refusal: MaintenanceTaskRefusal; task: MaintenanceTaskView | null };

/**
 * What the gateway methods need from the scheduler. The gateway puts it on the
 * request context as `maintenanceTasks`; a context without it answers every
 * `maintenance.tasks.*` call with `MAINTENANCE_TASKS_UNAVAILABLE_REASON`.
 *
 * Every call is synchronous and quick: it reads or flips scheduler state and
 * never waits for a run.
 */
export type MaintenanceTasksControl = {
  listTasks: () => MaintenanceTasksSnapshot;
  pause: (name: string) => MaintenanceTaskControlResult;
  resume: (name: string) => MaintenanceTaskControlResult;
  runNow: (name: string) => MaintenanceTaskControlResult;
};

/** The status word for a task's state, by the precedence of `MAINTENANCE_TASK_STATUSES`. */
export function maintenanceTaskStatus(state: {
  paused: boolean;
  running: boolean;
  runningLong: boolean;
}): MaintenanceTaskStatus {
  if (state.paused) {
    return "paused";
  }
  if (state.running && state.runningLong) {
    return "running-long";
  }
  return state.running ? "running" : "waiting";
}

/** A window's counts as the list reports them. */
export function toMaintenanceTaskTimings(window: MaintenanceTaskWindowCounts): MaintenanceTaskTimings {
  const ran = window.runs > 0;
  return {
    runs: window.runs,
    failures: window.failures,
    totalMs: Math.round(window.totalMs),
    averageMs: ran ? Math.round(window.totalMs / window.runs) : null,
    longestMs: ran ? Math.round(window.maxMs) : null,
    syncMs: Math.round(window.syncMs),
    longestSyncMs: ran ? Math.round(window.maxSyncMs) : null,
  };
}

/** A failure message cut to `MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS`, with an ellipsis when it was longer. */
export function clipMaintenanceTaskFailureMessage(message: string): string {
  if (message.length <= MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS) {
    return message;
  }
  return `${message.slice(0, MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS - 1)}…`;
}

function summarizeWindow(
  tasks: readonly MaintenanceTaskView[],
  pick: (task: MaintenanceTaskView) => MaintenanceTaskTimings,
  windowMs: number,
): MaintenanceSchedulerWindowSummary {
  let runs = 0;
  let failures = 0;
  let totalMs = 0;
  let syncMs = 0;
  for (const task of tasks) {
    const timings = pick(task);
    runs += timings.runs;
    failures += timings.failures;
    totalMs += timings.totalMs;
    syncMs += timings.syncMs;
  }
  return {
    windowMs,
    runs,
    failures,
    totalMs,
    syncMs,
    syncShare: windowMs > 0 ? Math.min(1, syncMs / windowMs) : null,
  };
}

/**
 * The `maintenance.tasks.list` answer from the scheduler's snapshot: the
 * snapshot as it is, each last-failure message cut to its limit, and the
 * scheduler's summary added up from the tasks, so it can never disagree with
 * the rows above it. The counts go by each row's status word, so a task is
 * counted once.
 */
export function buildMaintenanceTasksList(snapshot: MaintenanceTasksSnapshot, now: number): MaintenanceTasksList {
  const tasks = snapshot.tasks.map((task) =>
    task.lastFailure && task.lastFailure.message.length > MAINTENANCE_TASK_FAILURE_MESSAGE_MAX_CHARS
      ? {
          ...task,
          lastFailure: { ...task.lastFailure, message: clipMaintenanceTaskFailureMessage(task.lastFailure.message) },
        }
      : task,
  );
  return {
    ...snapshot,
    tasks,
    generatedAt: now,
    summary: {
      thisHour: summarizeWindow(tasks, (task) => task.thisHour, Math.max(0, now - snapshot.hourStartedAt)),
      sinceStart: summarizeWindow(tasks, (task) => task.sinceStart, Math.max(0, now - snapshot.startedAt)),
      tasks: tasks.length,
      running: tasks.filter((task) => task.status === "running" || task.status === "running-long").length,
      runningLong: tasks.filter((task) => task.status === "running-long").length,
      paused: tasks.filter((task) => task.status === "paused").length,
    },
  };
}

/**
 * The sentence a refusal is answered with, and the method that gets the caller
 * somewhere when there is one. `task` names the task by its label when the
 * scheduler knows it.
 */
export function describeMaintenanceTaskRefusal(
  refusal: MaintenanceTaskRefusal,
  name: string,
  task: Pick<MaintenanceTaskView, "label"> | null,
): { message: string; nextAction: string | null } {
  const called = `"${task?.label || name}"`;
  switch (refusal) {
    case "unknown_task":
      return {
        message: `No background task is named "${name}". ${MAINTENANCE_TASKS_LIST_METHOD} names every task.`,
        nextAction: MAINTENANCE_TASKS_LIST_METHOD,
      };
    case "not_pausable":
      return {
        message: `${called} cannot be paused, because other parts of the runtime depend on it. It can still be run now.`,
        nextAction: MAINTENANCE_TASKS_RUN_NOW_METHOD,
      };
    case "already_paused":
      return {
        message: `${called} is already paused. Resume it to let it run on its schedule again.`,
        nextAction: MAINTENANCE_TASKS_RESUME_METHOD,
      };
    case "not_paused":
      return { message: `${called} is not paused, so there is nothing to resume.`, nextAction: null };
    case "already_running":
      return {
        message: `${called} is running now, and a task never runs twice at once. Ask again once this run has finished.`,
        nextAction: null,
      };
    case "already_queued":
      return { message: `${called} is already queued to run next.`, nextAction: null };
    case "scheduler_stopped":
      return {
        message: "The background task scheduler has stopped because the runtime is shutting down or restarting.",
        nextAction: null,
      };
  }
}
