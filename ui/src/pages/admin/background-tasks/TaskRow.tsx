import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { MaintenanceTask, MaintenanceTaskAction } from "@/gateway/maintenanceTasksApi";
import { cn } from "@/lib/utils";
import {
  ACTION_WORDS,
  formatAgo,
  formatEvery,
  lastRunText,
  nextRunText,
  NOT_PAUSABLE_REASON,
  rowControls,
  runningForText,
  STATUS_WORDS,
  statusClasses,
  timingsText,
} from "./model";
import {
  CELL_LABEL,
  DESCRIPTION,
  NOT_PAUSABLE_BUTTON,
  REASON_NOTE,
  ROW_BUTTON,
  ROW_GRID,
  ROW_INSET,
  TOUCH_REACH,
} from "./row-classes";

/**
 * One maintenance task: its name and status, what it does, how often it runs, its last and next run, Pause or
 * Resume and Run now, and its numbers this hour and since start. A held control says why on a press.
 */
export function TaskRow({
  task,
  now,
  pending,
  held,
  onAct,
}: {
  task: MaintenanceTask;
  now: number;
  pending: MaintenanceTaskAction | null;
  /** Every control waits: the scheduler has stopped, or the runtime is out of reach. The notice above says which. */
  held: boolean;
  onAct: (task: MaintenanceTask, action: MaintenanceTaskAction) => void;
}) {
  const headingId = `background-task-${task.name}`;
  const pauseReasonId = `${headingId}-pause-reason`;
  const runNowReasonId = `${headingId}-run-now-reason`;
  const lastRun = lastRunText(task, now);
  const runningFor = runningForText(task, now);
  const { pause, runNowDisabledReason } = rowControls(task);
  const busy = pending !== null || held;
  const runNowHeld = busy || runNowDisabledReason !== null;
  // A held control says why on demand, to every way of reaching it, not only
  // in a hover title, which keyboard, touch and screen-reader users never get.
  // The reason is each control's accessible description at all times (a
  // description may point at hidden text), and a press shows it under the
  // controls: a press on a held Run now, or on "Can't be paused", which toggles it.
  const [pauseReasonShown, setPauseReasonShown] = useState(false);
  const [runNowReasonShown, setRunNowReasonShown] = useState(false);
  useEffect(() => {
    if (runNowDisabledReason === null) setRunNowReasonShown(false);
  }, [runNowDisabledReason]);

  return (
    <li aria-labelledby={headingId} className={cn(ROW_GRID, ROW_INSET, "py-3.5")}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={headingId} className="text-sm font-medium text-foreground">
            {task.label}
          </h3>
          <span
            className={cn(
              "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium [corner-shape:round]",
              statusClasses(task.status),
            )}
          >
            {STATUS_WORDS[task.status]}
          </span>
          {runningFor ? <span className="text-xs text-muted-foreground">{runningFor}</span> : null}
        </div>
      </div>

      <p className={DESCRIPTION}>{task.description}</p>

      <div className="text-xs text-foreground">
        <span className={CELL_LABEL}>How often </span>
        {formatEvery(task.intervalMs)}
      </div>

      <div className="text-xs text-foreground">
        <span className={CELL_LABEL}>Last run </span>
        <span>{lastRun.when}</span>
        {lastRun.duration ? (
          <span className="block text-muted-foreground">
            {lastRun.duration},{" "}
            <span className={lastRun.failed ? "font-medium text-destructive" : undefined}>{lastRun.failed ? "Failed" : "OK"}</span>
          </span>
        ) : null}
      </div>

      <div className="text-xs text-foreground">
        <span className={CELL_LABEL}>Next run </span>
        {nextRunText(task, now)}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1 [@container_bg-tasks_(min-width:52rem)]:justify-end [@container_bg-tasks_(min-width:52rem)]:pt-0">
        {pause ? (
          <Button
            variant="outline"
            size="sm"
            className={ROW_BUTTON}
            aria-disabled={busy}
            aria-label={`${ACTION_WORDS[pause].button} ${task.label}`}
            onClick={() => {
              if (!busy) onAct(task, pause);
            }}
          >
            <span aria-hidden="true" data-touch-reach className={TOUCH_REACH} />
            {ACTION_WORDS[pause].button}
          </Button>
        ) : (
          <button
            type="button"
            className={NOT_PAUSABLE_BUTTON}
            aria-expanded={pauseReasonShown}
            aria-describedby={pauseReasonId}
            onClick={() => setPauseReasonShown((shown) => !shown)}
          >
            <span aria-hidden="true" data-touch-reach className={TOUCH_REACH} />
            Can't be paused
          </button>
        )}
        <Button
          variant="outline"
          size="sm"
          className={ROW_BUTTON}
          aria-disabled={runNowHeld}
          aria-describedby={runNowDisabledReason !== null ? runNowReasonId : undefined}
          // The visible words first, so a voice command "click Run now" finds it (WCAG 2.5.3).
          aria-label={`${ACTION_WORDS.runNow.button}: ${task.label}`}
          onClick={() => {
            if (!runNowHeld) onAct(task, "runNow");
            else if (runNowDisabledReason !== null) setRunNowReasonShown(true);
          }}
        >
          <span aria-hidden="true" data-touch-reach className={TOUCH_REACH} />
          {ACTION_WORDS.runNow.button}
        </Button>
      </div>

      {pause === null ? (
        <p id={pauseReasonId} hidden={!pauseReasonShown} className={REASON_NOTE} data-reason-note>
          {NOT_PAUSABLE_REASON}
        </p>
      ) : null}
      {runNowDisabledReason !== null ? (
        <p id={runNowReasonId} hidden={!runNowReasonShown} className={REASON_NOTE} data-reason-note>
          {runNowDisabledReason}
        </p>
      ) : null}

      <dl className="mt-1 grid gap-x-6 gap-y-0.5 text-xs text-muted-foreground [@container_bg-tasks_(min-width:40rem)]:grid-cols-2 [@container_bg-tasks_(min-width:52rem)]:col-span-5">
        <div>
          <dt className="inline">This hour: </dt>
          <dd className="inline">{timingsText(task.thisHour)}</dd>
        </div>
        <div>
          <dt className="inline">Since start: </dt>
          <dd className="inline">{timingsText(task.sinceStart)}</dd>
        </div>
        {task.lastFailure ? (
          <div className="[@container_bg-tasks_(min-width:40rem)]:col-span-2">
            <dt className="inline font-medium text-destructive">Last failure {formatAgo(task.lastFailure.at, now)}: </dt>
            <dd className="inline break-words text-destructive">{task.lastFailure.message}</dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}
