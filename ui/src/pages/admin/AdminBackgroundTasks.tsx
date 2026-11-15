import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CircleSlash, RefreshCw, Timer } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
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
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { ACTION_WORDS, BACKGROUND_TASKS_POLL_MS } from "./background-tasks/model";
import { BackgroundTasksSkeleton, SchedulerSection, TasksSection } from "./background-tasks/TasksSections";

/**
 * Admin > Installation > Background Tasks (#69): the maintenance the runtime
 * does on its own schedule. Two sections: Scheduler (the counts and its time
 * this hour and since start) and Tasks (one row per task on one surface, with
 * Pause, Resume and Run now on the row). Just rows: no charts and no card per
 * task (operator, 2026-10-17; the house's section layout since 2026-11-15). It reads `maintenance.tasks.list`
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
    "sweeps, cleanups), which runs one task at a time so two never hold the runtime together. Under Tasks, each row is one task: " +
    "what it does, how often it runs, when it last ran, how long that took and whether it failed, when it runs next, " +
    "its status (Waiting, Running, Running long when a run has gone past its time limit, or Paused), and its runs, " +
    "failures and timings this hour and since the runtime started, with the last failure's message. The Scheduler section " +
    "above them adds the scheduler up: total maintenance time, the part that held the runtime's event loop and its share of the " +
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

export default function AdminBackgroundTasks() {
  useAssistDefinition(BACKGROUND_TASKS_ASSIST, "page");
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [pending, setPending] = useState<Record<string, MaintenanceTaskAction>>({});
  const loading = useRef(false);
  const showSkeleton = useDelayedTrue(state.kind === "loading", LOADER_DELAY_MS);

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

  /** Try again after a failed first read: the skeleton stands in while the read is out. */
  const retry = useCallback(() => {
    setState((prev) => (prev.kind === "error" ? { kind: "loading" } : prev));
    void refresh();
  }, [refresh]);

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

  let body: ReactNode;
  if (state.kind === "loading") {
    body = showSkeleton ? <BackgroundTasksSkeleton /> : null;
  } else if (state.kind === "unavailable") {
    body = (
      <EmptyState
        size="lg"
        icon={CircleSlash}
        title="Background tasks aren't available on this runtime"
        description="The runtime's maintenance scheduler is not reporting its tasks, so there is nothing to show or control here."
      />
    );
  } else if (state.kind === "error") {
    body = (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title="The background tasks could not be loaded"
          description={state.message}
          action={
            <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} disabled={!connected} onClick={retry}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  } else {
    const held = state.list.stopped || !connected;
    body = (
      <>
        {!connected ? (
          <Notice role="status" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>
              Not connected to the runtime. The rows below are from the last answer, and the controls wait until it is back.
            </NoticeText>
          </Notice>
        ) : state.error ? (
          <Notice role="status" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>{state.error} The rows below are from the last answer.</NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={() => void refresh()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : null}
        {state.list.stopped ? (
          <Notice role="status" tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <NoticeText>The scheduler has stopped while the runtime shuts down or restarts. Nothing can be changed until it is back.</NoticeText>
          </Notice>
        ) : null}
        <SchedulerSection summary={state.list.summary} />
        <TasksSection list={state.list} now={Date.now() + state.skewMs} held={held} pending={pending} onAct={act} />
      </>
    );
  }

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={Timer}
          title="Background Tasks"
          titleAction={
            <AssistExplainButton
              prompt="Explain the Background Tasks page: what these tasks do, what the numbers mean, and when I would pause one or run it now."
              title="Help with background tasks"
            />
          }
          description="The upkeep the runtime does on its own schedule, one task at a time, with Pause, Resume and Run now on each."
        />
      )}
    >
      {/* The size container the rows take their columns from (row-classes.ts). */}
      <div
        className="space-y-10 [container-name:bg-tasks] [container-type:inline-size]"
        data-background-tasks-room
        data-assist-surface="Admin › Background Tasks"
      >
        {body}
      </div>
    </PageShell>
  );
}
