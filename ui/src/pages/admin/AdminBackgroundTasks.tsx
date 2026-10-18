import { useCallback, useEffect, useRef, useState } from "react";
import { Timer } from "lucide-react";
import { toast } from "sonner";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  controlMaintenanceTask,
  listMaintenanceTasks,
  MaintenanceTasksError,
  type MaintenanceTask,
  type MaintenanceTaskAction,
  type MaintenanceTasksList,
} from "@/gateway/maintenanceTasksApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { cn } from "@/lib/utils";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import {
  ACTION_WORDS,
  BACKGROUND_TASKS_POLL_MS,
  formatAgo,
  formatEvery,
  lastRunText,
  nextRunText,
  NOT_PAUSABLE_REASON,
  rowControls,
  runningForText,
  schedulerCountsText,
  STATUS_WORDS,
  statusClasses,
  timingsText,
  windowLabel,
  windowSummaryText,
} from "./background-tasks/model";

/**
 * Admin > Installation > Background Tasks (#69): the maintenance the runtime
 * does on its own schedule, one row per task, with Pause, Resume and Run now
 * on the row, and one row for the scheduler as a whole. Just rows: no charts,
 * no cards, no panels (operator, 2026-10-17). It reads `maintenance.tasks.list`
 * on arrival and every five seconds while the tab is visible; the list is small
 * and made for this page, and no event says a task ran. A runtime that answers
 * that it has no tasks to report is not asked again every five seconds: only a
 * reconnect or coming back to the page asks again.
 */
const BACKGROUND_TASKS_ASSIST = defineAssist({
  id: "admin-background-tasks",
  title: "Background Tasks",
  coverage: {
    level: "partial",
    notes:
      "The agent can explain each task, its numbers and what the controls do. Pause, Resume and Run now are the operator's buttons; no agent tool presses them.",
  },
  summary:
    "Admin > Installation > Background Tasks: the maintenance the runtime does on its own schedule (health checks, " +
    "sweeps, cleanups), which runs one task at a time so two never hold the runtime together. Each row is one task: " +
    "what it does, how often it runs, when it last ran, how long that took and whether it failed, when it runs next, " +
    "its status (Waiting, Running, Running long when a run has gone past its time limit, or Paused), and its runs, " +
    "failures and timings this hour and since the runtime started, with the last failure's message. The first row " +
    "adds the scheduler up: total maintenance time, the part that held the runtime's event loop and its share of the " +
    "time covered, and how many tasks are running long or paused. Pause stops a task's scheduled runs until it is resumed or " +
    "the runtime restarts (a run already going finishes first). Run now queues one run next, even for a paused task, " +
    "but never while another task's run holds the queue (a run past its time limit lets the others go ahead, so a " +
    "Run now may start beside it). Right after a Run now, a task that is due goes first, so Run now never holds the " +
    "schedule off. The channel health check cannot be paused, because it runs the channel checks and keeps the " +
    "health every client is shown, but it can be run now. \"This hour\" is the time since the scheduler's last " +
    "hourly summary, which rolls an hour after the one before rather than on the clock hour, so the page says how " +
    "much time it covers, and the event loop's share is of that time. \"Since start\" is since the runtime last " +
    "started. The page refreshes itself every few seconds.",
  panel: { title: "Background Tasks", placeholder: "Ask about a background task…" },
  prompts: [
    {
      id: "explain-slow",
      label: "Which task is slowing things down?",
      prompt: "Looking at the Background Tasks page, which task takes the most time or holds the runtime longest, and is that a problem?",
    },
    {
      id: "explain-failure",
      label: "Why is a task failing?",
      prompt: "One of my background tasks shows failures. What does that task do, and what should I check?",
      mode: "draft",
    },
  ],
});

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; list: MaintenanceTasksList; skewMs: number; error: string | null }
  | { kind: "unavailable" }
  | { kind: "error"; message: string };

function replaceTask(list: MaintenanceTasksList, task: MaintenanceTask): MaintenanceTasksList {
  return { ...list, tasks: list.tasks.map((row) => (row.name === task.name ? task : row)) };
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

// The rows take their columns from the room the page gives them, not from the
// viewport (ui-responsive): beside a pinned sidebar a 1024px window leaves the
// page about 640px, where the fixed columns would crush the task's name, and
// below that they would push the row wider than the page. The tasks' wrapper
// is the `bg-tasks` size container; under 52rem of it each row stacks, with
// each cell's label shown. The variant is spelled out in every class, since
// Tailwind only builds the classes it finds written whole.
//
// Every row is a grid of its own, so the heading row and the task rows share
// their columns only because every track has a fixed width: an `auto` controls
// track sized itself to each row's buttons (Pause, Resume, or "Can't be
// paused", beside Run now), and the fraction column before it took what was
// left, so How often, Last run and Next run moved from row to row and away from
// their headings. 12rem holds the widest pair, "Can't be paused" and Run now
// (183px in Inter).
const ROW_GRID =
  "grid grid-cols-1 gap-x-4 gap-y-1.5 [@container_bg-tasks_(min-width:52rem)]:grid-cols-[minmax(0,1fr)_8.5rem_8rem_8rem_12rem] [@container_bg-tasks_(min-width:52rem)]:items-start";
const CELL_LABEL =
  "text-[10px] font-medium uppercase tracking-wide text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:sr-only";
// A control the operator cannot use right now stays focusable and says so
// (`aria-disabled`), rather than taking `disabled`: a focused button that turns
// disabled drops focus to the page, and a keyboard user who pressed Pause would
// start again from the top instead of landing on Resume.
const HELD = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
// The row's buttons keep the compact h-8 look, and on a touch screen an
// invisible layer inside each takes a press 6px above and below it, to the
// 44px a finger needs (dev-skills/ui-responsive), so a tap meant for Run now
// that lands just off it does not miss. The layer is placed from inside the
// 1px outline, hence 7px. Not sideways: the buttons are 8px apart.
const ROW_BUTTON = cn("relative h-8 text-xs", HELD);
const TOUCH_REACH = "absolute inset-x-0 -inset-y-[7px] hidden [@media(pointer:coarse)]:block";
// "Can't be paused" reads as the plain words it was, with a dotted underline
// saying a press explains it. It is as tall as the row's buttons, so the same
// layer takes a finger's press to 44px, and the global focus ring draws round it.
const NOT_PAUSABLE_BUTTON =
  "relative inline-flex h-8 items-center rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground";
// A held control's reason, under the controls: across the whole row, set to its
// right, where the controls are, once the row has its columns. No display class,
// which would beat the `hidden` attribute.
// Pinned to the second grid row, so the four cells after it in source order
// still fill the first row beside the name.
const DESCRIPTION =
  "text-xs italic text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:col-span-5 [@container_bg-tasks_(min-width:52rem)]:row-start-2";

const REASON_NOTE =
  "text-xs text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:col-span-5 [@container_bg-tasks_(min-width:52rem)]:text-right";

export default function AdminBackgroundTasks() {
  useAssistDefinition(BACKGROUND_TASKS_ASSIST, "page");
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [pending, setPending] = useState<Record<string, MaintenanceTaskAction>>({});
  const loading = useRef(false);

  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const list = await listMaintenanceTasks(gateway);
      setState({ kind: "ready", list, skewMs: list.generatedAt - Date.now(), error: null });
    } catch (err) {
      if (err instanceof MaintenanceTasksError && err.unavailable) {
        setState({ kind: "unavailable" });
        return;
      }
      const message = errorMessage(err, "The background tasks could not be loaded.");
      // Keep the rows on screen when a later read fails; say so above them.
      setState((prev) => (prev.kind === "ready" ? { ...prev, error: message } : { kind: "error", message }));
    } finally {
      loading.current = false;
    }
  }, [gateway]);

  useEffect(() => {
    if (connected) void refresh();
  }, [connected, refresh]);
  // "Not available" is the runtime's standing answer (a gateway started without
  // maintenance), not a passing failure, so the page stops asking; the connect
  // effect above asks again on a reconnect, which may be a different runtime.
  useVisiblePolling(() => void refresh(), connected && state.kind !== "unavailable", BACKGROUND_TASKS_POLL_MS);

  const act = useCallback(
    async (task: MaintenanceTask, action: MaintenanceTaskAction) => {
      setPending((prev) => ({ ...prev, [task.name]: action }));
      try {
        const updated = await controlMaintenanceTask(gateway, action, task.name);
        setState((prev) => (prev.kind === "ready" ? { ...prev, list: replaceTask(prev.list, updated) } : prev));
        toast.success(ACTION_WORDS[action].done(task.label));
      } catch (err) {
        if (err instanceof MaintenanceTasksError && err.task) {
          const current = err.task;
          setState((prev) => (prev.kind === "ready" ? { ...prev, list: replaceTask(prev.list, current) } : prev));
        }
        toast.error(errorMessage(err, "The task could not be changed."));
      } finally {
        setPending((prev) => {
          const next = { ...prev };
          delete next[task.name];
          return next;
        });
        void refresh();
      }
    },
    [gateway, refresh],
  );

  const header = (
    <PageHeader
      icon={Timer}
      title="Background Tasks"
      titleAction={
        <AssistExplainButton
          prompt="Explain the Background Tasks page: what these tasks do, what the numbers mean, and when I would pause one or run it now."
          title="Help with background tasks"
        />
      }
      description="The maintenance the runtime does on its own schedule, one task at a time. Pause a task, resume it, or run it now."
    />
  );

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Admin › Background Tasks">
        {header}
        {state.kind === "loading" ? (
          <p className="text-sm text-muted-foreground">Loading background tasks…</p>
        ) : state.kind === "unavailable" ? (
          <div className="py-6">
            <p className="text-sm font-medium text-foreground">Background tasks aren't available on this runtime.</p>
            <p className="mt-1 text-xs text-muted-foreground">
              The runtime's maintenance scheduler is not reporting its tasks, so there is nothing to show or control here.
            </p>
          </div>
        ) : state.kind === "error" ? (
          <Notice role="alert" tone="danger">
            <NoticeText>{state.message}</NoticeText>
          </Notice>
        ) : (
          <TaskRows
            list={state.list}
            now={Date.now() + state.skewMs}
            error={state.error}
            offline={!connected}
            pending={pending}
            onAct={act}
          />
        )}
      </div>
    </PageShell>
  );
}

function TaskRows({
  list,
  now,
  error,
  offline,
  pending,
  onAct,
}: {
  list: MaintenanceTasksList;
  now: number;
  error: string | null;
  /** The connection to the runtime is down: nothing refreshes and no control can reach it. */
  offline: boolean;
  pending: Record<string, MaintenanceTaskAction>;
  onAct: (task: MaintenanceTask, action: MaintenanceTaskAction) => void;
}) {
  const { summary } = list;
  return (
    <div className="space-y-3 [container-name:bg-tasks] [container-type:inline-size]" data-background-tasks-room>
      {offline ? (
        <Notice role="status" tone="warning">
          <NoticeText>
            Not connected to the runtime. The rows below are from the last answer, and the controls wait until it is back.
          </NoticeText>
        </Notice>
      ) : error ? (
        <Notice role="status" tone="warning">
          <NoticeText>{error} The rows below are from the last answer.</NoticeText>
        </Notice>
      ) : null}
      {list.stopped ? (
        <Notice role="status" tone="warning">
          <NoticeText>The scheduler has stopped while the runtime shuts down or restarts. Nothing can be changed until it is back.</NoticeText>
        </Notice>
      ) : null}

      <section aria-label="Scheduler" className="border-b border-border pb-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-sm font-semibold text-foreground">Scheduler</h2>
          <span className="text-xs text-muted-foreground">
            {schedulerCountsText(summary)}
          </span>
        </div>
        <dl className="mt-1 grid gap-x-6 gap-y-0.5 text-xs text-muted-foreground [@container_bg-tasks_(min-width:40rem)]:grid-cols-2">
          <div>
            <dt className="inline font-medium text-foreground">{windowLabel(summary.thisHour, "hour")}: </dt>
            <dd className="inline">{windowSummaryText(summary.thisHour)}</dd>
          </div>
          <div>
            <dt className="inline font-medium text-foreground">{windowLabel(summary.sinceStart, "start")}: </dt>
            <dd className="inline">{windowSummaryText(summary.sinceStart)}</dd>
          </div>
        </dl>
      </section>

      {list.tasks.length === 0 ? (
        <p className="text-sm text-muted-foreground">The scheduler has no tasks.</p>
      ) : (
        <div>
          <h2 className="sr-only">Tasks</h2>
          <div
            aria-hidden="true"
            className={cn(
              ROW_GRID,
              "hidden pb-2 text-xs font-medium text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:grid",
            )}
          >
            <span>Task</span>
            <span>How often</span>
            <span>Last run</span>
            <span>Next run</span>
            {/* The controls column's heading: empty, but in the grid, so it holds its track as the rows do. */}
            <span data-controls-heading />
          </div>
          {/* The Scheduler section's rule closes it; the list draws its own top
              rule only where the heading row stands between the two, so a
              stacked layout shows one line, not two 12px apart. */}
          <ul
            aria-label="Background tasks"
            className="divide-y divide-border border-border [@container_bg-tasks_(min-width:52rem)]:border-t"
          >
            {list.tasks.map((task) => (
              <TaskRow
                key={task.name}
                task={task}
                now={now}
                pending={pending[task.name] ?? null}
                held={list.stopped || offline}
                onAct={onAct}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TaskRow({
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
    <li aria-labelledby={headingId} className={cn(ROW_GRID, "py-3")}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 id={headingId} className="text-sm font-medium text-foreground">
            {task.label}
          </h3>
          <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium", statusClasses(task.status))}>
            {STATUS_WORDS[task.status]}
          </span>
          {runningFor ? <span className="text-xs text-muted-foreground">{runningFor}</span> : null}
        </div>
      </div>

      {/* Its own row across every column once the columns appear (operator,
          2026-10-18), so a long description no longer stretches the name
          cell; on a phone it stays where the source order puts it, under the
          name. */}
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

      <div className="flex flex-wrap items-center gap-2 [@container_bg-tasks_(min-width:52rem)]:justify-end">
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

      <dl className="grid gap-x-6 gap-y-0.5 text-xs text-muted-foreground [@container_bg-tasks_(min-width:40rem)]:grid-cols-2 [@container_bg-tasks_(min-width:52rem)]:col-span-5">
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
