import { useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { MoreHorizontal, Play } from "lucide-react";

import { RunBar } from "@/components/dashboard/RunTable";
import { agentDisplayName, type RunOutcome } from "@/components/dashboard/run-rows";
import { RowActionsContextMenu, RowActionsDropdown } from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import type { CronJob } from "./cron-utils";
import { formatAbsolute } from "./cron-utils";
import {
  browserTimezone,
  describeSchedule,
  isTimerJob,
  jobView,
  nextRunView,
  scheduleTimezone,
  stripOutcomes,
} from "./scheduled-model";
import { jobActions, jobHref, type JobActionHandlers } from "./scheduled-actions";
import { BAR_TONE, JOB_GRID, SCHEDULED_ROW } from "./scheduled-styles";
import { RunStrip, ScheduledTile, StatusWord } from "./scheduled-ui";

type Props = JobActionHandlers & {
  job: CronJob;
  now: number;
  /** The job's recent runs, oldest first, from the run log. */
  outcomes?: RunOutcome[];
  agent?: AgentEntry;
};

/**
 * One scheduled job in the Scheduled list. The name opens the job's page;
 * Run now, the pause switch and the menu sit above that link as their own
 * controls. The switch names what it will do ("Pause Daily review"), because
 * "enabled" is the stored field's word, not the person's.
 */
export default function CronJobRow({
  job,
  now,
  outcomes,
  agent,
  onToggle,
  onRun,
  onEdit,
  onClone,
  cloneDisabled,
  cloneDisabledReason,
  onRequestDelete,
}: Props) {
  // Stops a context-menu-dismissing click from also following the row's link.
  const menuClosedAtRef = useRef(0);
  const navigate = useNavigate();
  const href = jobHref(job);
  const view = jobView(job, now);
  const next = nextRunView(job, now);
  const timer = isTimerJob(job);
  const running = view.health === "running";
  const busy = view.live?.bar.shape === "sweep";
  const tz = scheduleTimezone(job.schedule);
  const schedule = `${describeSchedule(job.schedule)}${tz && tz !== browserTimezone() ? ` (${tz})` : ""}`;
  const agentName = agentDisplayName(agent, job.agentId);
  const actions = jobActions(job, {
    onToggle, onRun, onEdit, onClone, cloneDisabled, cloneDisabledReason, onRequestDelete,
    onOpen: () => navigate(href),
  });

  return (
    <RowActionsContextMenu
      items={actions}
      onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
    >
      <li
        data-job-id={job.id}
        className={cn(
          JOB_GRID,
          BAR_TONE[view.tone],
          SCHEDULED_ROW,
        )}
      >
        <div className="col-start-1 row-start-1">
          <ScheduledTile timer={timer} paused={!job.enabled} />
        </div>

        <div className="col-start-2 row-start-1 min-w-0">
          <Link
            to={href}
            onClick={(event) => { if (Date.now() - menuClosedAtRef.current < 200) event.preventDefault(); }}
            className={cn(
              "block truncate text-sm font-semibold after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
              job.enabled ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {job.name}
          </Link>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate" title={schedule}>{schedule}</span>
            {timer && job.payload.kind === "sessionInput" ? (
              <>
                <span aria-hidden className="shrink-0">·</span>
                <span className="shrink-0 tabular-nums">Timer {job.state.completedRuns ?? 0}/{job.payload.maxRuns}</span>
              </>
            ) : null}
            {agentName ? (
              <>
                <span aria-hidden className="shrink-0">·</span>
                <img
                  src={getAgentAvatarUrl(agent ?? { id: job.agentId ?? "" })}
                  onError={handleAvatarError(agent ?? { id: job.agentId ?? "" })}
                  alt=""
                  className="h-4 w-4 shrink-0 rounded-full object-cover"
                />
                <span className="hidden truncate sm:inline">{agentName}</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="col-span-4 row-start-2 min-w-0 md:col-span-1 md:col-start-3 md:row-start-1">
          <div className={cn(!busy && "mb-1.5", "flex items-baseline justify-between gap-3 text-xs")}>
            <span className="min-w-0 truncate text-muted-foreground" title={view.detail}>
              {view.detail ?? ""}
            </span>
            <StatusWord tone={view.tone} busy={busy}>{view.status}</StatusWord>
          </div>
          {busy ? null : view.live ? (
            <RunBar bar={view.live.bar} label={job.name} valueText={view.live.status} />
          ) : (
            <RunStrip outcomes={stripOutcomes(job, outcomes)} label={`Recent runs of ${job.name}`} />
          )}
        </div>

        <div
          className="col-start-3 row-start-1 whitespace-nowrap text-right md:col-start-4"
          title={next.atMs ? formatAbsolute(next.atMs) : undefined}
        >
          <div className={cn("text-sm tabular-nums", next.quiet ? "text-muted-foreground" : "text-foreground")}>
            {next.label}
          </div>
          {next.clock ? <div className="hidden text-xs text-muted-foreground md:block">{next.clock}</div> : null}
        </div>

        <div className="relative z-10 col-start-4 row-start-1 flex items-center justify-end gap-1 md:col-start-5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="hidden h-8 w-8 text-muted-foreground hover:text-foreground md:inline-flex"
            onClick={onRun}
            disabled={running}
            title="Run now"
            aria-label={`Run ${job.name} now`}
          >
            <Play aria-hidden className="h-4 w-4" />
          </Button>
          <Switch
            size="sm"
            checked={job.enabled}
            onCheckedChange={onToggle}
            title={job.enabled ? "Pause" : "Resume"}
            aria-label={job.enabled ? `Pause ${job.name}` : `Resume ${job.name}`}
            className="mx-1 hidden md:inline-flex"
          />
          <RowActionsDropdown
            items={actions}
            modal={false}
            align="end"
            ariaLabel={`Actions for ${job.name}`}
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground hover:text-foreground"
                aria-label={`Actions for ${job.name}`}
              >
                <MoreHorizontal aria-hidden className="h-4 w-4" />
              </Button>
            }
          />
        </div>
      </li>
    </RowActionsContextMenu>
  );
}
