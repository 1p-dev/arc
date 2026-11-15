import { formatDurationSpan } from "@/lib/duration";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import type {
  MaintenanceSchedulerWindowSummary,
  MaintenanceTask,
  MaintenanceTaskAction,
  MaintenanceTaskStatus,
  MaintenanceTaskTimings,
} from "@/gateway/maintenanceTasksApi";

/**
 * The words and rules of Admin > Background Tasks, as pure functions of the
 * runtime's answer and a clock reading, so the page renders them and the tests
 * read them without a DOM.
 */

/** How often the page reads the list again while it is visible. */
export const BACKGROUND_TASKS_POLL_MS = 5_000;

export const STATUS_WORDS: Record<MaintenanceTaskStatus, string> = {
  waiting: "Waiting",
  running: "Running",
  "running-long": "Running long",
  paused: "Paused",
};

/**
 * A pause is the operator's own choice, so it wears the strong "you did this"
 * tone; a run past its ceiling arrived on its own and wears the automatic one
 * (both from `lib/modelAvailability`, which owns that pair). Running and
 * Waiting are ordinary states.
 */
const STATUS_CLASSES: Record<MaintenanceTaskStatus, string> = {
  paused: availabilityToneClasses("intent"),
  "running-long": availabilityToneClasses("automatic"),
  // Opaque tints on the card, so the words never sit on a translucent fill (ui-tokens): the running tone, and a
  // neutral one for Waiting, which `--muted` would lose against the dark card.
  running: "bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  waiting: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

export function statusClasses(status: MaintenanceTaskStatus): string {
  return STATUS_CLASSES[status] ?? STATUS_CLASSES.waiting;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "Every 30 seconds", "Every 5 minutes", "Every hour", "Every 6 hours". */
export function formatEvery(intervalMs: number): string {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return "Unknown";
  if (intervalMs % HOUR === 0) {
    const hours = intervalMs / HOUR;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  if (intervalMs % MINUTE === 0) {
    const minutes = intervalMs / MINUTE;
    return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
  }
  if (intervalMs < 2 * MINUTE) {
    return `Every ${plural(Math.round(intervalMs / SECOND), "second", "seconds")}`;
  }
  return `Every ${Math.round(intervalMs / MINUTE)} minutes`;
}

/** How long a run took: "under 1ms", "45ms", "1.2s", "12s", "2m 5s", "1h 4m". */
export function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1) return "under 1ms";
  if (ms < SECOND) return `${Math.round(ms)}ms`;
  if (ms < 10 * SECOND) return `${(ms / SECOND).toFixed(1)}s`;
  if (ms < MINUTE) return `${Math.round(ms / SECOND)}s`;
  if (ms < HOUR) {
    const minutes = Math.floor(ms / MINUTE);
    const seconds = Math.round((ms % MINUTE) / SECOND);
    return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.round((ms % HOUR) / MINUTE);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** "just now", "12s ago", "3m ago", "2h ago". */
export function formatAgo(instant: number, now: number): string {
  if (now - instant < 5 * SECOND) return "just now";
  return `${formatDurationSpan(now - instant, "elapsed")} ago`;
}

/** "in 25s", "in 4m", "in 5h 59m". */
function formatIn(ms: number): string {
  if (ms < MINUTE) return `in ${Math.max(1, Math.ceil(ms / SECOND))}s`;
  return `in ${formatDurationSpan(ms, "countdown")}`;
}

/** The Next run cell. */
export function nextRunText(task: MaintenanceTask, now: number): string {
  if (task.runNowRequestedAt !== null) return "Queued to run next";
  if (task.pausedAt !== null) return "Not while paused";
  if (task.nextDueAt === null) return "After this run";
  if (task.nextDueAt <= now) return "Due now";
  return formatIn(task.nextDueAt - now);
}

/**
 * The Last run cell: when the last finished run started, then how long it took
 * and how it went. A run still in flight is beside the status word instead.
 */
export function lastRunText(
  task: MaintenanceTask,
  now: number,
): { when: string; duration: string | null; failed: boolean } {
  if (!task.lastRun) return { when: "Not yet", duration: null, failed: false };
  const { startedAt, durationMs, result } = task.lastRun;
  return { when: formatAgo(startedAt, now), duration: formatRunDuration(durationMs), failed: result === "failed" };
}

/**
 * How long the run in flight has gone on, beside the status word: "for 12s".
 * A paused task can still be finishing a run, and says so here, since the
 * status word is Paused.
 */
export function runningForText(task: MaintenanceTask, now: number): string | null {
  if (task.runningSince === null) return null;
  const elapsed = formatRunDuration(Math.max(0, now - task.runningSince));
  if (task.status === "paused") {
    return `finishing a run that has gone on ${elapsed}${task.runningLong ? ", longer than it should" : ""}`;
  }
  return `for ${elapsed}`;
}

/** One window's counts and timings, as the row prints them. */
export function timingsText(timings: MaintenanceTaskTimings): string {
  if (timings.runs === 0) return "No runs";
  const parts = [
    plural(timings.runs, "run", "runs"),
    `${timings.failures} failed`,
    `${formatRunDuration(timings.totalMs)} total`,
  ];
  if (timings.averageMs !== null) parts.push(`average ${formatRunDuration(timings.averageMs)}`);
  if (timings.longestMs !== null) parts.push(`longest ${formatRunDuration(timings.longestMs)}`);
  if (timings.longestSyncMs !== null) parts.push(`longest on the event loop ${formatRunDuration(timings.longestSyncMs)}`);
  return parts.join(", ");
}

/** A share of a window, from 0 to 1, as a percentage that never rounds a real share to nothing. */
export function formatShare(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return "—";
  if (share === 0) return "0%";
  if (share < 0.001) return "under 0.1%";
  return `${(share * 100).toFixed(1)}%`;
}

/**
 * The scheduler summary's name for one window, with how much time it covers.
 * "This hour" is the window since the scheduler's last hourly summary line
 * (`evt=maintenance_summary`), which rolls an hour after the one before on the
 * scheduler's own clock, not on the hour, so two minutes after a roll it holds
 * two minutes of runs. "Since start" begins when the runtime last started. The
 * span is the window's own `windowMs`, the time its share is a share of.
 */
export function windowLabel(summary: MaintenanceSchedulerWindowSummary, of: "hour" | "start"): string {
  if (of === "start") {
    return summary.windowMs < 5 * SECOND ? "Since start (just now)" : `Since start (${formatDurationSpan(summary.windowMs, "elapsed")} ago)`;
  }
  return summary.windowMs < 5 * SECOND
    ? "This hour (just begun)"
    : `This hour (the last ${formatDurationSpan(summary.windowMs, "elapsed")})`;
}

/** The scheduler summary's line for one window. The share is of the window's own time, not of a whole hour. */
export function windowSummaryText(summary: MaintenanceSchedulerWindowSummary): string {
  return [
    plural(summary.runs, "run", "runs"),
    `${summary.failures} failed`,
    `${formatRunDuration(summary.totalMs)} of maintenance`,
    `${formatRunDuration(summary.syncMs)} on the event loop (${formatShare(summary.syncShare)} of that time)`,
  ].join(", ");
}

/**
 * The scheduler row's counts. The runtime counts each task once, by the status
 * its row shows: running counts the rows that say Running or Running long, the
 * second among the first, so the line says it as part of them; a paused task
 * still finishing a run is one of the paused ones.
 */
export function schedulerCountsText(summary: { tasks: number; running: number; runningLong: number; paused: number }): string {
  const { running, runningLong } = summary;
  const runningPart =
    runningLong === 0
      ? `${running} running`
      : runningLong >= running
        ? `${running} running long`
        : `${running} running (${runningLong} of them running long)`;
  return `${plural(summary.tasks, "task", "tasks")}: ${runningPart}, ${summary.paused} paused`;
}

/** Why a task offers no Pause, shown when the operator presses "Can't be paused". */
export const NOT_PAUSABLE_REASON = "Other parts of the runtime depend on this task, so it cannot be paused. Run now still works.";

/** Which controls a row offers, and why one is held. */
export function rowControls(task: MaintenanceTask): {
  pause: "pause" | "resume" | null;
  runNowDisabledReason: string | null;
} {
  const pause = task.pausedAt !== null ? "resume" : task.pausable ? "pause" : null;
  let runNowDisabledReason: string | null = null;
  if (task.runningSince !== null) runNowDisabledReason = "It is running now, and a task never runs twice at once.";
  else if (task.runNowRequestedAt !== null) runNowDisabledReason = "It is already queued to run next.";
  return { pause, runNowDisabledReason };
}

export const ACTION_WORDS: Record<MaintenanceTaskAction, { button: string; done: (label: string) => string }> = {
  pause: { button: "Pause", done: (label) => `${label} paused` },
  resume: { button: "Resume", done: (label) => `${label} resumed` },
  runNow: { button: "Run now", done: (label) => `${label} queued to run next` },
};
