import { CalendarClock } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import type { MaintenanceTask, MaintenanceTaskAction, MaintenanceTasksList } from "@/gateway/maintenanceTasksApi";
import { cn } from "@/lib/utils";
import { schedulerCountsText, windowLabel, windowSummaryText } from "./model";
import { ROW_GRID, ROW_INSET } from "./row-classes";
import { TaskRow } from "./TaskRow";

/**
 * The scheduler as a whole: how many tasks and what they are doing, and its time over the window since its last
 * hourly summary and since the runtime started, with the event loop's share of that time.
 */
export function SchedulerSection({ summary }: { summary: MaintenanceTasksList["summary"] }) {
  return (
    <section aria-labelledby="bg-tasks-scheduler-heading" data-bg-tasks-scheduler className="space-y-4">
      <SectionHeader
        headingId="bg-tasks-scheduler-heading"
        title="Scheduler"
        count={schedulerCountsText(summary)}
        testId="bg-tasks-scheduler-header"
        description="It runs one task at a time, so two never hold the runtime together."
      />
      <dl className="grid gap-px overflow-hidden rounded-xl bg-border shadow-surface [@container_bg-tasks_(min-width:40rem)]:grid-cols-2">
        {([
          [summary.thisHour, "hour"],
          [summary.sinceStart, "start"],
        ] as const).map(([span, of]) => (
          <div key={of} className={cn("space-y-1 bg-card py-3.5", ROW_INSET)}>
            <dt className="text-xs text-muted-foreground">{windowLabel(span, of)}</dt>
            <dd className="text-sm text-foreground">{windowSummaryText(span)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * Every task, on one surface: the column headings (once the room has the columns), then one row per task. With no
 * task at all, an empty state says so.
 */
export function TasksSection({
  list,
  now,
  held,
  pending,
  onAct,
}: {
  list: MaintenanceTasksList;
  now: number;
  held: boolean;
  pending: Record<string, MaintenanceTaskAction>;
  onAct: (task: MaintenanceTask, action: MaintenanceTaskAction) => void;
}) {
  return (
    <section aria-labelledby="bg-tasks-tasks-heading" data-bg-tasks-tasks className="space-y-4">
      <SectionHeader
        headingId="bg-tasks-tasks-heading"
        title="Tasks"
        testId="bg-tasks-tasks-header"
        description="Each task's schedule, its last and next run, and its runs and timings this hour and since the runtime started."
      />
      {list.tasks.length === 0 ? (
        <div className={SECTION_LIST_CLASS}>
          <EmptyState
            icon={CalendarClock}
            title="The scheduler has no tasks"
            description="Nothing is scheduled on this runtime yet. Tasks show here once a part of the runtime registers one."
          />
        </div>
      ) : (
        <div className={SECTION_LIST_CLASS}>
          <div
            aria-hidden="true"
            data-bg-tasks-columns
            className={cn(
              ROW_GRID,
              ROW_INSET,
              "hidden py-2.5 text-xs font-medium text-muted-foreground [@container_bg-tasks_(min-width:52rem)]:grid",
            )}
          >
            <span>Task</span>
            <span>How often</span>
            <span>Last run</span>
            <span>Next run</span>
            {/* The controls column's heading: empty, but in the grid, so it holds its track as the rows do. */}
            <span data-controls-heading />
          </div>
          <ul aria-label="Background tasks" className="divide-y divide-border">
            {list.tasks.map((task) => (
              <TaskRow
                key={task.name}
                task={task}
                now={now}
                pending={pending[task.name] ?? null}
                held={held}
                onAct={onAct}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** The page's shape while the first read is out, shown only once it has lasted 300 ms (ui-design). */
export function BackgroundTasksSkeleton() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading background tasks" data-bg-tasks-skeleton>
      <div className="space-y-4">
        <Skeleton className="h-6 w-28 rounded-md" />
        <div className="grid gap-px overflow-hidden rounded-xl bg-border shadow-surface [@container_bg-tasks_(min-width:40rem)]:grid-cols-2">
          {[0, 1].map((cell) => (
            <div key={cell} className={cn("space-y-2 bg-card py-3.5", ROW_INSET)}>
              <Skeleton className="h-3 w-32 rounded-md" />
              <Skeleton className="h-4 w-full max-w-sm rounded-md" />
            </div>
          ))}
        </div>
      </div>
      <div className="space-y-4">
        <Skeleton className="h-6 w-20 rounded-md" />
        <div className={SECTION_LIST_CLASS}>
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className={cn("space-y-2 py-4", ROW_INSET)}>
              <Skeleton className="h-4 w-48 rounded-md" />
              <Skeleton className="h-3 w-72 max-w-full rounded-md" />
              <Skeleton className="h-3 w-56 max-w-full rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
