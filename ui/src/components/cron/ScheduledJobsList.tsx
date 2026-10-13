import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Plus, RefreshCw } from "lucide-react";

import type { RunOutcome } from "@/components/dashboard/run-rows";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import CronJobRow from "./CronJobRow";
import { jobHref } from "./scheduled-actions";
import type { CronJob } from "./cron-utils";
import { formatAbsolute } from "./cron-utils";
import {
  formatUntil,
  groupJobs,
  nextUp,
  SORTS,
  STATUS_FILTERS,
  statusCounts,
  type ScheduledSort,
  type ScheduledStatusFilter,
} from "./scheduled-model";
import { JOB_GRID, SCHEDULED_CARD, SCHEDULED_HEADER_ROW } from "./scheduled-styles";
import { ScheduledEmptyRow, ScheduledGroupRow } from "./scheduled-ui";
import type { ScheduledJobActions } from "./useScheduledJobActions";

export interface ScheduledEmptyState {
  title: string;
  description?: string;
  /** Offer to create the first job, with this label. */
  createLabel?: string;
}

/**
 * The Scheduled list: a toolbar (what runs next, how many run now, the
 * Status and Sort dropdowns, refresh) over one table on the surface card,
 * grouped Running now, Needs attention, Up next and Paused. Paused folds
 * behind its label while the list shows every job.
 */
export function ScheduledJobsList({
  jobs,
  loading,
  now,
  outcomes,
  agentsById,
  status,
  sort,
  onStatusChange,
  onSortChange,
  onRefresh,
  runningCount,
  actions,
  empty,
  footer,
}: {
  jobs: CronJob[];
  loading: boolean;
  now: number;
  outcomes: Map<string, RunOutcome[]>;
  agentsById: Map<string, AgentEntry>;
  status: ScheduledStatusFilter;
  sort: ScheduledSort;
  onStatusChange: (status: ScheduledStatusFilter) => void;
  onSortChange: (sort: ScheduledSort) => void;
  onRefresh: () => void;
  /** Jobs running in the whole scope, which may be more than the loaded rows show. */
  runningCount: number;
  actions: ScheduledJobActions;
  empty: ScheduledEmptyState;
  footer?: ReactNode;
}) {
  const [pausedOpen, setPausedOpen] = useState(false);
  const counts = statusCounts(jobs);
  const groups = groupJobs(jobs, status, sort);
  const upNext = nextUp(jobs, now);
  const createGuard = actions.createGuard;

  const rows = (list: CronJob[]) => list.map((job) => (
    <CronJobRow
      key={job.id}
      job={job}
      now={now}
      outcomes={outcomes.get(job.id)}
      agent={job.agentId ? agentsById.get(job.agentId) : undefined}
      onToggle={(enabled) => void actions.toggle(job, enabled)}
      onRun={() => void actions.run(job)}
      onEdit={() => actions.edit(job)}
      onClone={() => actions.clone(job)}
      cloneDisabled={createGuard.disabled}
      cloneDisabledReason={createGuard.reason}
      onRequestDelete={() => actions.requestDelete(job)}
    />
  ));

  return (
    <section aria-label="Scheduled jobs" className="w-full">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-1">
        <div className="flex min-w-0 flex-1 basis-60 flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
          {upNext?.state.nextRunAtMs ? (
            <span className="min-w-0 truncate text-muted-foreground" title={formatAbsolute(upNext.state.nextRunAtMs)}>
              Next:{" "}
              <Link to={jobHref(upNext)} className="font-semibold text-foreground underline-offset-4 hover:underline">
                {upNext.name}
              </Link>{" "}
              <span className="tabular-nums">{formatUntil(upNext.state.nextRunAtMs, now)}</span>
            </span>
          ) : null}
          {runningCount > 0 ? (
            <span className="font-semibold tabular-nums text-foreground">
              {runningCount} {runningCount === 1 ? "job" : "jobs"} running
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Select value={status} onValueChange={(value) => onStatusChange(value as ScheduledStatusFilter)}>
            <SelectTrigger aria-label="Status" className="h-8 w-[10.5rem] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_FILTERS.map((option) => (
                <SelectItem key={option.value} value={option.value} className="text-xs">
                  {option.label}
                  <span className="ml-1.5 tabular-nums text-muted-foreground">{counts[option.value]}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(value) => onSortChange(value as ScheduledSort)}>
            <SelectTrigger aria-label="Sort" className="h-8 w-[8rem] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SORTS.map((option) => (
                <SelectItem key={option.value} value={option.value} className="text-xs">
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            onClick={onRefresh}
            title="Refresh"
            aria-label="Refresh"
          >
            <RefreshCw aria-hidden className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className={SCHEDULED_CARD}>
        {groups.length > 0 ? (
          <div
            aria-hidden
            className={cn(JOB_GRID, SCHEDULED_HEADER_ROW)}
          >
            <span />
            <span>Name</span>
            <span>Recent runs</span>
            <span className="text-right">Next run</span>
            <span />
          </div>
        ) : null}
        <ul aria-label="Scheduled jobs">
          {loading && jobs.length === 0 ? (
            <ScheduledEmptyRow loading>Loading scheduled jobs...</ScheduledEmptyRow>
          ) : groups.length === 0 ? (
            <li className="px-6 py-12 text-center">
              <p className="text-sm font-semibold text-foreground">{empty.title}</p>
              {empty.description ? <p className="mt-1 text-sm text-muted-foreground">{empty.description}</p> : null}
              {empty.createLabel ? (
                <ProjectActionGuardTooltip reason={createGuard.reason}>
                  <Button
                    type="button"
                    size="sm"
                    className="mt-4 h-8 gap-1.5 px-3 text-xs"
                    onClick={actions.create}
                    disabled={createGuard.disabled}
                  >
                    <Plus aria-hidden className="h-3.5 w-3.5" strokeWidth={2.5} />
                    {empty.createLabel}
                  </Button>
                </ProjectActionGuardTooltip>
              ) : null}
            </li>
          ) : (
            groups.map((group) => {
              const folds = group.key === "paused" && status === "all";
              const open = !folds || pausedOpen;
              return (
                <Fragment key={group.key}>
                  <ScheduledGroupRow
                    label={group.label}
                    count={group.jobs.length}
                    expanded={folds ? open : undefined}
                    onToggle={folds ? () => setPausedOpen((value) => !value) : undefined}
                  />
                  {open ? rows(group.jobs) : null}
                </Fragment>
              );
            })
          )}
        </ul>
        {footer}
      </div>
    </section>
  );
}
