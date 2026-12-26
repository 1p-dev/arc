import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { RunBar } from "@/components/dashboard/RunTable";
import { agentDisplayName, type RunOutcome } from "@/components/dashboard/run-rows";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { formatRelative, formatRuntime } from "@/lib/automations";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import type { Project } from "@/monitors/projects";
import { ChatDeliveryWords } from "./ChatDeliveryTitle";
import type { CronJob, CronRunLogEntry } from "./cron-utils";
import { formatAbsolute } from "./cron-utils";
import {
  deliveryWords,
  describeOutcomes,
  describeSchedule,
  failureWords,
  firstLine,
  formatUntil,
  formatWhen,
  isTimerJob,
  jobView,
  latestFailure,
  OUTCOME_WORD,
  outcomeCounts,
  payloadText,
  runOutcome,
  scheduleTimezone,
  sessionTargetWords,
} from "./scheduled-model";
import { BAR_TONE } from "./scheduled-styles";
import { RunStrip, StatusWord } from "./scheduled-ui";

const CARD = "rounded-2xl bg-card p-5 shadow-surface";

function Fact({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1.5 min-w-0">
        <div className="text-base font-semibold text-foreground">{value}</div>
        {detail ? <div className="mt-1 text-xs text-muted-foreground">{detail}</div> : null}
      </dd>
    </div>
  );
}

/**
 * A failing job's notice: how many times in a row, the last error, and the
 * run to open. Says nothing when the job is fine.
 */
export function ScheduledJobFailure({ job, recent, now }: { job: CronJob; recent: CronRunLogEntry[]; now: number }) {
  const view = jobView(job, now);
  // Not while a new run of it goes on: the operator started it again.
  const stoppedAfterActing = job.state.stoppedAfterActing === true && view.health !== "running";
  if (view.health !== "failing" && !stoppedAfterActing) return null;
  const failure = latestFailure(recent);
  const error = firstLine(job.state.lastError) ?? firstLine(failure?.error);
  return (
    <Notice tone="danger" accent role="alert">
      <NoticeTitle>{stoppedAfterActing ? "Stopped" : view.status}</NoticeTitle>
      {error ? <NoticeText className="break-words">{error}</NoticeText> : null}
      {stoppedAfterActing ? (
        <NoticeText>
          Part of its work may already be done, so Arc won't run it again. Check what was done, then run it again from
          this page if you still need it.
        </NoticeText>
      ) : null}
      {failure ? (
        <NoticeEnd>
          <Link
            to={`/cron/${encodeURIComponent(job.id)}/${failure.ts}`}
            className="whitespace-nowrap text-xs font-semibold text-foreground underline-offset-4 hover:underline"
          >
            Open the run
          </Link>
        </NoticeEnd>
      ) : null}
    </Notice>
  );
}

/**
 * A job at a glance: when it runs next, how its last run went, its schedule
 * in words (with the expression and timezone under it), and the strip of its
 * recent runs.
 */
export function ScheduledJobFacts({
  job,
  now,
  outcomes,
  runtimeTimezone,
}: {
  job: CronJob;
  now: number;
  /** The job's latest runs, oldest first. */
  outcomes: RunOutcome[];
  runtimeTimezone?: string;
}) {
  const view = jobView(job, now);
  const last = runOutcome(job.state.lastRunStatus ?? job.state.lastStatus);
  const tz = scheduleTimezone(job.schedule);
  const counts = outcomeCounts(outcomes);

  let next: { value: ReactNode; detail?: ReactNode };
  if (view.live) {
    const busy = view.live.bar.shape === "sweep";
    next = {
      value: <StatusWord tone="running" busy={busy} className="text-base">Running now</StatusWord>,
      detail: busy ? (
        view.live.status
      ) : (
        <div className={cn("mt-1 space-y-1.5", BAR_TONE.running)}>
          <div>{view.live.status}</div>
          <RunBar bar={view.live.bar} label={job.name} valueText={view.live.status} />
        </div>
      ),
    };
  } else if (!job.enabled) {
    next = { value: <span className="text-muted-foreground">Paused</span>, detail: "Resume it to schedule the next run" };
  } else if (job.state.nextRunAtMs) {
    next = {
      value: <span className="tabular-nums" title={formatAbsolute(job.state.nextRunAtMs)}>{formatUntil(job.state.nextRunAtMs, now)}</span>,
      detail: formatWhen(job.state.nextRunAtMs, now),
    };
  } else {
    next = { value: <span className="text-muted-foreground">Not scheduled</span>, detail: "It has no more runs" };
  }

  const lastAt = job.state.lastRunAtMs;
  const lastDetail = lastAt
    ? [
        formatRelative(lastAt, now),
        job.state.lastDurationMs != null ? `took ${formatRuntime(job.state.lastDurationMs)}` : null,
        job.state.lastDeliveryStatus === "not-delivered" ? "not delivered" : null,
      ].filter(Boolean).join(" · ")
    : undefined;

  const scheduleDetail = [
    job.schedule.kind === "cron" ? job.schedule.expr : null,
    tz ?? (job.schedule.kind === "cron" || job.schedule.kind === "times" ? runtimeTimezone : null),
    job.deleteAfterRun ? "removes itself after it runs" : null,
  ].filter(Boolean).join(" · ");

  return (
    <section aria-label="At a glance" className={CARD}>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
        <Fact label="Next run" value={next.value} detail={next.detail} />
        <Fact
          label="Last run"
          value={last ? <StatusWord tone={last} className="text-base">{OUTCOME_WORD[last]}</StatusWord> : <span className="text-muted-foreground">No runs yet</span>}
          detail={lastAt ? <span title={formatAbsolute(lastAt)}>{lastDetail}</span> : undefined}
        />
        <Fact
          label="Schedule"
          value={<span className="break-words">{describeSchedule(job.schedule)}</span>}
          detail={scheduleDetail ? <span className="break-words font-mono">{scheduleDetail}</span> : undefined}
        />
        <Fact
          label="Recent runs"
          value={<RunStrip outcomes={outcomes} slots={20} label={`Recent runs of ${job.name}`} className="mt-2" />}
          detail={outcomes.length === 0
            ? "No runs yet"
            : counts.failed
              ? `${counts.failed} of the last ${outcomes.length} failed`
              : describeOutcomes(outcomes)}
        />
      </dl>
    </section>
  );
}

function AboutRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-foreground [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * What the job tells its agent, then who runs it, where, where the result
 * goes, what happens when it fails, its projects and its record.
 */
export function ScheduledJobAbout({
  job,
  agent,
  projects,
  onEditProjects,
}: {
  job: CronJob;
  agent?: AgentEntry;
  /** The projects the job belongs to; undefined when Projects are off. */
  projects?: Array<Pick<Project, "id" | "name" | "avatar">>;
  onEditProjects?: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const payload = payloadText(job);
  const long = payload.text.length > 320 || payload.text.split("\n").length > 6;
  const agentName = agentDisplayName(agent, job.agentId);
  const model = job.payload.kind === "agentTurn" ? job.payload.model : undefined;
  const timeout = job.payload.kind === "agentTurn" ? job.payload.timeoutSeconds : undefined;

  return (
    <section aria-labelledby="scheduled-about-heading" className={cn(CARD, "space-y-5")}>
      <h2 id="scheduled-about-heading" className="text-base font-semibold text-foreground">About</h2>

      <div>
        <div className="text-xs font-medium text-muted-foreground">{payload.label}</div>
        <p className={cn("mt-1.5 whitespace-pre-wrap text-sm leading-6 text-foreground [overflow-wrap:anywhere]", long && !showAll && "line-clamp-6")}>
          {payload.text || "–"}
        </p>
        {long ? (
          <button
            type="button"
            onClick={() => setShowAll((value) => !value)}
            className="mt-1 text-xs font-semibold text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {showAll ? "Show less" : "Show all"}
          </button>
        ) : null}
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm">
        <AboutRow label="Agent">
          {job.agentId ? (
            <Link
              to={`/agents/${encodeURIComponent(job.agentId)}`}
              className="inline-flex max-w-full items-center gap-1.5 font-medium underline-offset-4 hover:underline"
            >
              <img
                src={getAgentAvatarUrl(agent ?? { id: job.agentId })}
                onError={handleAvatarError(agent ?? { id: job.agentId })}
                alt=""
                className="h-4 w-4 shrink-0 rounded-full object-cover"
              />
              <span className="truncate">{agentName}</span>
            </Link>
          ) : (
            <span className="text-muted-foreground">The default agent</span>
          )}
        </AboutRow>
        <AboutRow label="Runs in">{sessionTargetWords(job.sessionTarget)}</AboutRow>
        <AboutRow label="Result">
          {job.delivery?.mode === "chat" && job.delivery.sessionKey ? (
            <ChatDeliveryWords sessionKey={job.delivery.sessionKey} />
          ) : (
            deliveryWords(job)
          )}
        </AboutRow>
        <AboutRow label="If it fails">{failureWords(job)}</AboutRow>
        {job.payload.kind === "agentTurn" ? (
          <AboutRow label="Model">{model ?? <span className="text-muted-foreground">The agent's routing</span>}</AboutRow>
        ) : null}
        {timeout ? <AboutRow label="Time limit">{formatRuntime(timeout * 1000)}</AboutRow> : null}
        {isTimerJob(job) && job.payload.kind === "sessionInput" ? (
          <AboutRow label="Callbacks">{job.state.completedRuns ?? 0} of {job.payload.maxRuns}</AboutRow>
        ) : null}
        {projects ? (
          <AboutRow label="Projects">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {projects.length === 0 ? <span className="text-muted-foreground">None</span> : null}
              {projects.map((project) => (
                <span key={project.id} className="inline-flex min-w-0 items-center gap-1.5">
                  <ProjectAvatar project={project} size="sm" />
                  <span className="truncate">{project.name}</span>
                </span>
              ))}
              {onEditProjects ? (
                <button
                  type="button"
                  onClick={onEditProjects}
                  className="text-xs font-semibold text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  Change
                </button>
              ) : null}
            </span>
          </AboutRow>
        ) : null}
        <AboutRow label="Created">{formatAbsolute(job.createdAtMs)}</AboutRow>
        <AboutRow label="Last changed">{formatAbsolute(job.updatedAtMs)}</AboutRow>
        <AboutRow label="ID"><span className="font-mono text-xs">{job.id}</span></AboutRow>
      </dl>
    </section>
  );
}
