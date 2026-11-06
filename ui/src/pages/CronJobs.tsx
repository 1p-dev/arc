import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { CalendarClock, Clock, Copy, FolderKanban, Loader2, MoreHorizontal, Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";

import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import CronRunHistory from "@/components/cron/CronRunHistory";
import FlowTriggersSection from "@/components/cron/FlowTriggersSection";
import { ScheduledJobsList, type ScheduledEmptyState } from "@/components/cron/ScheduledJobsList";
import { ScheduledJobAbout, ScheduledJobFacts, ScheduledJobFailure } from "@/components/cron/ScheduledJobDetail";
import type { CronJob, CronRunLogEntry } from "@/components/cron/cron-utils";
import {
  describeSchedule,
  isTimerJob,
  jobHealth,
  recentOutcomesByJob,
  runOutcome,
  SORTS,
  STATUS_FILTERS,
  type ScheduledSort,
  type ScheduledStatusFilter,
} from "@/components/cron/scheduled-model";
import { useNow, useScheduledAutoRefresh } from "@/components/cron/scheduled-hooks";
import { SCHEDULED_FOOTER, SOFT_BUTTON } from "@/components/cron/scheduled-styles";
import { StatusWord } from "@/components/cron/scheduled-ui";
import { useScheduledJobActions, type ScheduledJobActions } from "@/components/cron/useScheduledJobActions";
import type { RunOutcome } from "@/components/dashboard/run-rows";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useCronJobs } from "@/hooks/useCronJobs";
import { isEntityInProject, useProjectLinks } from "@/hooks/useProjectLinks";
import type { AgentEntry } from "@/monitors/agents";
import { useAgentList } from "@/monitors/hooks";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  getEntityProjectIds,
  reconcileProjectEntities,
  type Project,
} from "@/monitors/projects";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

const CRON_ASSIST_DEF = defineAssist({
  id: "cron",
  title: "Scheduled Jobs",
  coverage: {
    level: "full",
    notes:
      "The assistant manages ordinary schedules end to end (create, edit, run now, pause, delete). Short " +
      "current-chat timers also appear here; they cannot be edited or cloned, but can be run, paused, opened " +
      "and removed. Deleting or pausing either kind is treated as a change worth confirming first.",
  },
  summary:
    "The Scheduled Jobs page lists recurring jobs and short timers tied to a chat in one table, grouped " +
    "Running now, Needs attention, Up next and Paused: each row has the schedule in words, the last result " +
    "over a strip of recent runs, the next run, Run now, a pause switch and a menu. Status and Sort dropdowns " +
    "filter and order it; Recent runs below lists the latest runs across jobs. Opening a job shows its own " +
    "page: next run, last run, schedule and recent runs at a glance, every run with its result, error, model " +
    "and transcript, and what the job tells its agent. The page follows the project chosen in the sidebar; " +
    "All projects widens it. The assistant manages both kinds; describe the timing in plain words.",
  skills: ["ui-cron"],
  panel: {
    title: "Scheduled Jobs",
    placeholder: "Ask about scheduled jobs…",
    greeting: "I can set up a recurring job, change its timing, run it now, pause it, or remove it.",
  },
  prompts: [
    {
      id: "schedule-job",
      label: "Schedule something",
      mode: "draft",
      prompt: "Set up a recurring job for me. I want it to: ",
    },
    {
      id: "review-schedules",
      label: "Review my schedules",
      prompt:
        "Walk me through my scheduled jobs: what each one does, when it runs, and whether any look stale " +
        "or broken.",
    },
  ],
});

export default function CronJobs() {
  useAssistDefinition(CRON_ASSIST_DEF, "page");
  const { ready } = useProject();
  if (!ready) {
    return (
      <PageShell>
        <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedCronJobs />;
}

type CronApi = ReturnType<typeof useCronJobs>;

interface PageProps {
  cron: CronApi;
  /** The loaded jobs that belong to the scope. */
  scopedJobs: CronJob[];
  actions: ScheduledJobActions;
  agentsById: Map<string, AgentEntry>;
  now: number;
  refresh: () => void;
}

/**
 * `/cron` is the list and `/cron/<jobId>` a job's own page, with
 * `/cron/<jobId>/<runTs>` opening one run on it. Both read the same scoped
 * list and share one set of actions, so the editor and the delete
 * confirmation behave the same on each.
 */
function ResolvedCronJobs() {
  const { jobId, runTs } = useParams();
  const navigate = useNavigate();
  const agents = useAgentList();
  const gw = useGateway();
  const { enabled: projectsEnabled, scopeProjectId } = useProject();
  const cron = useCronJobs(scopeProjectId);
  const projectLinks = useProjectLinks("scheduled_task");
  const { jobs, loadJobs, loadStatus } = cron;

  useEffect(() => {
    if (!projectsEnabled || gw.status !== "connected" || jobs.length === 0) return;
    void reconcileProjectEntities(gw, "scheduled_task", jobs.map((job) => job.id)).catch(() => undefined);
  }, [gw, jobs, projectsEnabled]);

  const scopedJobs = useMemo(
    () => scopeProjectId !== undefined
      ? jobs.filter((job) => isEntityInProject(projectLinks, job.id, scopeProjectId))
      : jobs,
    [scopeProjectId, jobs, projectLinks],
  );

  // A job's page reads the fullest page (200) so a job past the list's first
  // 50 stays on its page across refreshes; the list pages with Load more.
  const refresh = useCallback(() => {
    void loadJobs(jobId ? { limit: 200 } : undefined);
    void loadStatus();
  }, [jobId, loadJobs, loadStatus]);

  const actions = useScheduledJobActions({
    api: cron,
    refresh,
    agents,
    runtimeTimezone: cron.status?.timezone,
    onDeleted: jobId ? () => navigate("/cron") : undefined,
  });

  const watched = useMemo(
    () => (jobId ? scopedJobs.filter((job) => job.id === jobId) : scopedJobs),
    [jobId, scopedJobs],
  );
  useScheduledAutoRefresh(watched, refresh);
  const now = useNow(watched.some((job) => job.state.runningAtMs));

  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const pageProps: PageProps = { cron, scopedJobs, actions, agentsById, now, refresh };

  return (
    <>
      {jobId
        ? <ScheduledJobPage {...pageProps} jobId={jobId} highlightTs={runTs ? Number(runTs) : undefined} />
        : <ScheduledListPage {...pageProps} />}
      {actions.dialogs}
    </>
  );
}

function oneOf<T extends string>(options: Array<{ value: T }>, raw: string | null): T {
  return options.find((option) => option.value === raw)?.value ?? options[0].value;
}

function ScheduledListPage({ cron, scopedJobs, actions, agentsById, now, refresh }: PageProps) {
  const { enabled: projectsEnabled, selectedProject, allProjects } = useProject();
  const { query } = useHeaderSearch();
  // Status and sort live in the URL, as the Dashboard's filters do, so a link
  // can open the list already narrowed (`/cron?status=attention`).
  const [params, setParams] = useSearchParams();
  const status = oneOf<ScheduledStatusFilter>(STATUS_FILTERS, params.get("status"));
  const sort = oneOf<ScheduledSort>(SORTS, params.get("sort"));
  const setParam = (key: "status" | "sort", value: string, fallback: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === fallback) next.delete(key);
      else next.set(key, value);
      return next;
    }, { replace: true });
  };

  const { loadRuns, loadJobs, summary, total, hasMore, loading, error, jobs } = cron;
  const searched = useMemo(() => {
    if (!query) return scopedJobs;
    const q = query.toLowerCase();
    return scopedJobs.filter((job) =>
      job.name.toLowerCase().includes(q)
      || job.description?.toLowerCase().includes(q)
      || job.agentId?.toLowerCase().includes(q));
  }, [query, scopedJobs]);

  // One page of the scope's run log feeds every row's strip. It is read again
  // when a job's last run changes, which the list's own refresh reports.
  const runsKey = useMemo(
    () => scopedJobs.map((job) => `${job.id}:${job.state.lastRunAtMs ?? 0}`).join("|"),
    [scopedJobs],
  );
  const [outcomes, setOutcomes] = useState<Map<string, RunOutcome[]>>(() => new Map());
  useEffect(() => {
    let alive = true;
    Promise.resolve(loadRuns({ scope: "all", limit: 200 }))
      .then((result) => { if (alive && result) setOutcomes(recentOutcomesByJob(result.entries, 12)); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [loadRuns, runsKey]);

  const scopedTotal = summary?.total ?? total;
  const enabledCount = summary?.enabledCount ?? jobs.filter((job) => job.enabled).length;
  const runningCount = summary?.runningCount ?? scopedJobs.filter((job) => job.state.runningAtMs).length;
  usePageSubtitle(`${scopedTotal} jobs, ${enabledCount} active`);

  const selectedProjectName = selectedProject?.name ?? "the selected project";
  const scopeCopy = projectsEnabled
    ? allProjects ? "across all projects" : `in ${selectedProjectName}`
    : "on this installation";
  const lead = "Work that runs itself on a timetable you set, like a daily summary or a weekly tidy-up, so it happens without you asking.";
  const description = loading
    ? `${lead} Checking scheduled jobs ${scopeCopy}…`
    : `${lead} ${scopedTotal} scheduled ${scopedTotal === 1 ? "job" : "jobs"} ${scopeCopy}; ${enabledCount} active.`;

  const hasScopedJobs = scopedTotal > 0;
  const empty: ScheduledEmptyState = query
    ? { title: "No jobs match your search" }
    : hasScopedJobs
      ? {
          title: status === "paused" ? "No paused scheduled jobs" : status === "attention" ? "Nothing needs attention" : "No active scheduled jobs",
          description: "Change the status filter to see the others.",
        }
      : projectsEnabled && !allProjects
        ? {
            title: `No scheduled jobs in ${selectedProjectName}`,
            description: "Create one for this project, or choose All projects from the project menu to check elsewhere.",
            createLabel: "Create a scheduled job",
          }
        : {
            title: "No scheduled jobs yet",
            description: "Schedule any agent to run on a recurring timetable or once at a set time.",
            createLabel: "Create your first scheduled job",
          };

  const footer = hasMore ? (
    <div className={SCHEDULED_FOOTER}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="my-1 h-8 text-xs text-muted-foreground"
        disabled={loading}
        onClick={() => void loadJobs({ offset: jobs.length, append: true })}
      >
        {loading ? "Loading…" : `Load more (${Math.max(0, total - jobs.length)} remaining)`}
      </Button>
    </div>
  ) : null;

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={Clock}
          title="Scheduled Jobs"
          description={description}
          titleAction={(
            <AssistExplainButton
              prompt="Explain what scheduled jobs are in Player One: how a schedule is set, what happens when one fires, and how I check whether last night's run worked."
              title="Help with scheduled jobs"
            />
          )}
          actions={(
            <ProjectActionGuardTooltip reason={actions.createGuard.reason}>
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1.5 px-3 text-xs"
                onClick={actions.create}
                disabled={actions.createGuard.disabled}
              >
                <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
                New job
              </Button>
            </ProjectActionGuardTooltip>
          )}
        />
      }
    >
      {error ? (
        <Notice tone="danger" accent className="mb-6">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}
      <div className="space-y-10">
        <ScheduledJobsList
          jobs={searched}
          loading={loading}
          now={now}
          outcomes={outcomes}
          agentsById={agentsById}
          status={status}
          sort={sort}
          onStatusChange={(value) => setParam("status", value, "all")}
          onSortChange={(value) => setParam("sort", value, "next")}
          onRefresh={refresh}
          runningCount={runningCount}
          actions={actions}
          empty={empty}
          footer={footer}
        />
        {hasScopedJobs ? (
          <CronRunHistory jobId={null} loadRuns={loadRuns} title="Recent runs" pageSize={8} refreshKey={runsKey} now={now} />
        ) : null}
        {/* Flow-embedded schedules: read-only here, managed on /manage/flows. */}
        <FlowTriggersSection />
      </div>
    </PageShell>
  );
}

function ScheduledJobPage({
  cron,
  scopedJobs,
  actions,
  agentsById,
  now,
  jobId,
  highlightTs,
}: PageProps & { jobId: string; highlightTs?: number }) {
  const gw = useGateway();
  const { enabled: projectsEnabled, allProjects, selectedProject, projects } = useProject();
  const { loadRuns, loadJobs, loading, hasMore } = cron;
  const job = scopedJobs.find((item) => item.id === jobId) ?? null;
  usePageSubtitle(job?.name ?? "Scheduled job");

  // The list reads 50 jobs at first; a job past them is looked for in the
  // fullest page the runtime gives (200), once.
  const [widened, setWidened] = useState(false);
  useEffect(() => {
    if (job || loading || !hasMore || widened) return;
    setWidened(true);
    void loadJobs({ limit: 200 });
  }, [job, loading, hasMore, widened, loadJobs]);

  // The latest runs feed the strip and the failure notice's link.
  const runsKey = `${jobId}:${job?.state.lastRunAtMs ?? 0}:${job?.state.runningAtMs ?? 0}`;
  const [recent, setRecent] = useState<CronRunLogEntry[]>([]);
  useEffect(() => {
    let alive = true;
    Promise.resolve(loadRuns({ id: jobId, scope: "job", limit: 20 }))
      .then((result) => { if (alive && result) setRecent(result.entries); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [loadRuns, jobId, runsKey]);
  const outcomes = useMemo(
    () => recent.map((entry) => runOutcome(entry.status)).filter((outcome): outcome is NonNullable<typeof outcome> => outcome != null).reverse(),
    [recent],
  );

  const [projectIds, setProjectIds] = useState<string[] | null>(null);
  const jobUpdatedAt = job?.updatedAtMs;
  useEffect(() => {
    if (!projectsEnabled || jobUpdatedAt === undefined) return;
    let alive = true;
    getEntityProjectIds(gw, "scheduled_task", jobId)
      .then((ids) => { if (alive) setProjectIds(ids); })
      .catch(() => { if (alive) setProjectIds(null); });
    return () => { alive = false; };
  }, [gw, jobId, projectsEnabled, jobUpdatedAt]);
  const jobProjects = useMemo(() => {
    if (!projectsEnabled || projectIds === null) return undefined;
    const ids = projectIds.length > 0 ? projectIds : [DEFAULT_PROJECT_ID];
    return ids.map((id): Pick<Project, "id" | "name" | "avatar"> =>
      projects.find((project) => project.id === id)
      ?? { id, name: id === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : id, avatar: { kind: "default" } });
  }, [projectIds, projects, projectsEnabled]);

  const timer = job ? isTimerJob(job) : false;
  const health = job ? jobHealth(job) : null;
  const menu: RowAction[] = job
    ? [
        ...(!timer
          ? [
              {
                key: "clone",
                label: "Clone",
                icon: Copy,
                onSelect: () => actions.clone(job),
                disabled: actions.createGuard.disabled,
                hint: actions.createGuard.reason ?? undefined,
              },
              ...(projectsEnabled
                ? [{ key: "projects", label: "Edit projects", icon: FolderKanban, onSelect: () => actions.edit(job, "projects") }]
                : []),
            ]
          : []),
        { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: !timer, onSelect: () => actions.requestDelete(job) },
      ]
    : [];

  const headerActions = job ? (
    <>
      <Button
        type="button"
        size="sm"
        className="h-8 gap-1.5 px-3 text-xs"
        onClick={() => void actions.run(job)}
        disabled={health === "running"}
      >
        <Play aria-hidden className="h-3.5 w-3.5" />
        Run now
      </Button>
      <Button type="button" variant="ghost" size="sm" className={SOFT_BUTTON} onClick={() => void actions.toggle(job, !job.enabled)}>
        {job.enabled ? <Pause aria-hidden className="h-3.5 w-3.5" /> : <Play aria-hidden className="h-3.5 w-3.5" />}
        {job.enabled ? "Pause" : "Resume"}
      </Button>
      {!timer ? (
        <Button type="button" variant="ghost" size="sm" className={SOFT_BUTTON} onClick={() => actions.edit(job)}>
          <Pencil aria-hidden className="h-3.5 w-3.5" />
          Edit
        </Button>
      ) : null}
      <RowActionsDropdown
        items={menu}
        align="end"
        ariaLabel={`More actions for ${job.name}`}
        trigger={(
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 rounded-full bg-card text-foreground shadow-surface hover:bg-accent"
            aria-label={`More actions for ${job.name}`}
          >
            <MoreHorizontal aria-hidden className="h-4 w-4" />
          </Button>
        )}
      />
    </>
  ) : null;

  const titleAction = health === "running"
    ? <StatusWord tone="running" className="text-xs">Running</StatusWord>
    : health === "failing"
      ? <StatusWord tone="failed" className="text-xs">Needs attention</StatusWord>
      : health === "paused"
        ? <StatusWord tone="paused" className="text-xs">Paused</StatusWord>
        : undefined;

  const missing = !job && !loading;

  return (
    <PageShell
      pageHeader={
        <div className="flex items-start gap-2 sm:gap-3">
          {/* The page carries its own way back to the list at every width
              (private-repo/1p/plans/ui-shell/, B1 as overturned). */}
          <PageBackButton to="/cron" label="Back to Scheduled" className="mt-[9px]" />
          <PageHeader
            className="min-w-0 flex-1"
            icon={CalendarClock}
            title={job?.name ?? "Scheduled job"}
            description={job ? job.description?.trim() || describeSchedule(job.schedule) : undefined}
            titleAction={titleAction}
            actions={headerActions}
          />
        </div>
      }
    >
      <div className="space-y-8">
        {missing ? (
          <Notice tone="warning" accent>
            <NoticeText>
              {projectsEnabled && !allProjects
                ? `This scheduled job is not in ${selectedProject?.name ?? "the selected project"}, or it has been deleted. Choose All projects from the project menu to look for it everywhere.`
                : "This scheduled job no longer exists. Any runs it left are below."}
            </NoticeText>
          </Notice>
        ) : null}
        {!job && loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
            Loading the scheduled job...
          </div>
        ) : null}
        {job ? (
          <>
            <ScheduledJobFailure job={job} recent={recent} now={now} />
            <ScheduledJobFacts job={job} now={now} outcomes={outcomes} runtimeTimezone={cron.status?.timezone} />
          </>
        ) : null}
        {/* One minmax(0, 1fr) column on a phone, so a long unbroken token in a
            run or in the job's message cannot widen the page past the screen. */}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_24rem]">
          <CronRunHistory
            jobId={jobId}
            loadRuns={loadRuns}
            highlightTs={highlightTs}
            title="Runs"
            refreshKey={runsKey}
            now={now}
          />
          {job ? (
            <div className="lg:pt-11">
              <ScheduledJobAbout
                job={job}
                agent={job.agentId ? agentsById.get(job.agentId) : undefined}
                projects={jobProjects}
                onEditProjects={!timer && projectsEnabled ? () => actions.edit(job, "projects") : undefined}
              />
            </div>
          ) : null}
        </div>
      </div>
    </PageShell>
  );
}
