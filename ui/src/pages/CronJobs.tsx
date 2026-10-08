import { useCallback, useEffect, useState, useMemo } from "react";
import { useParams } from "react-router-dom";
import { Plus, RefreshCw, Clock, SlidersHorizontal, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import { Badge } from "@/components/ui/badge";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useAgentList } from "@/monitors/hooks";
import { useCronJobs } from "@/hooks/useCronJobs";
import FlowTriggersSection from "@/components/cron/FlowTriggersSection";
import CronJobRow from "@/components/cron/CronJobRow";
import CronJobForm from "@/components/cron/CronJobForm";
import CronRunHistory from "@/components/cron/CronRunHistory";
import TimeText from "@/components/cron/TimeText";
import type { CronJob } from "@/components/cron/cron-utils";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { isEntityInProject, useProjectLinks } from "@/hooks/useProjectLinks";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { reconcileProjectEntities, registerProjectEntityCreated, registerProjectEntityDeleted } from "@/monitors/projects";
import { Notice, NoticeText } from "@/components/ui/notice";
type View = "list" | "runs";

const CRON_ASSIST_DEF = defineAssist({
  id: "cron",
  title: "Scheduled Jobs",
  coverage: {
    level: "full",
    notes:
      "The assistant manages ordinary schedules end to end (create, edit, run now, delete). Short " +
      "current-chat timers also appear here; their rows are read-only apart from run history and removal. " +
      "Deleting or disabling either kind is treated as a change worth confirming first.",
  },
  summary:
    "The Scheduled Jobs page shows recurring jobs and short timers tied to a chat. Ordinary jobs can be " +
    "created, edited, run now or deleted. Timer rows show completed callbacks but cannot be " +
    "edited or cloned here. It starts with the project selected in the header; All projects expands the " +
    "same list across projects. The assistant manages both kinds; describe the timing in plain words.",
  skills: ["ui-cron"],
  panel: {
    title: "Scheduled Jobs",
    placeholder: "Ask about scheduled jobs…",
    greeting: "I can set up a recurring job, change its timing, run it now, or remove it.",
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

function ResolvedCronJobs() {
  const agents = useAgentList();
  const gw = useGateway();
  const projectContext = useProject();
  const {
    enabled: projectsEnabled,
    selectedProject,
    allProjects,
    scopeProjectId: effectiveProjectId,
    lastProjectId,
    requireProjectId,
  } = projectContext;
  const createJobGuard = useProjectActionGuard("create");
  const {
    jobs, total, hasMore, summary, loading, error, status,
    loadJobs, loadStatus, addJob, updateJob, removeJob, runJob, loadRuns,
  } = useCronJobs(effectiveProjectId);
  const projectLinks = useProjectLinks("scheduled_task");

  useEffect(() => {
    if (!projectsEnabled || gw.status !== "connected" || jobs.length === 0) return;
    void reconcileProjectEntities(gw, "scheduled_task", jobs.map((job) => job.id)).catch(() => undefined);
  }, [gw, jobs, projectsEnabled]);

  const scopedJobs = useMemo(
    () => effectiveProjectId !== undefined
      ? jobs.filter((job) => isEntityInProject(projectLinks, job.id, effectiveProjectId))
      : jobs,
    [effectiveProjectId, jobs, projectLinks],
  );

  // Filters
  const { query } = useHeaderSearch();
  const [enabledFilter, setEnabledFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [sortBy, setSortBy] = useState<"nextRunAtMs" | "updatedAtMs" | "name">("nextRunAtMs");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [showFilters, setShowFilters] = useState(false);

  // Form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingJob, setEditingJob] = useState<CronJob | null>(null);
  const [cloneSource, setCloneSource] = useState<CronJob | null>(null);
  const [busy, setBusy] = useState(false);

  // Delete confirmation state (hoisted to page level so the dialog
  // survives the row unmounting after the job list refreshes)
  const [deleteTarget, setDeleteTarget] = useState<CronJob | null>(null);

  // Run history state
  const [view, setView] = useState<View>("list");
  const [runsJobId, setRunsJobId] = useState<string | null>(null);
  const [runsJobName, setRunsJobName] = useState<string | undefined>();

  // Deep link from the Automations Hub: /cron/<jobId> opens that job's run
  // history and /cron/<jobId>/<runTs> highlights the specific run, so a
  // scheduled-task card lands on the run event rather than the index.
  const { jobId: deepLinkJob, runTs: deepLinkRunTs } = useParams();
  useEffect(() => {
    if (!deepLinkJob) return;
    setRunsJobId(deepLinkJob);
    setView("runs");
  }, [deepLinkJob]);
  useEffect(() => {
    if (!deepLinkJob) return;
    const j = jobs.find((x) => x.id === deepLinkJob);
    if (j) setRunsJobName(j.name);
  }, [deepLinkJob, jobs]);

  // Subtitle
  const scopedTotal = summary?.total ?? total;
  const enabledCount = summary?.enabledCount ?? jobs.filter((job) => job.enabled).length;
  usePageSubtitle(`${scopedTotal} jobs, ${enabledCount} active`);

  const scopedNextRunAtMs = summary?.nextRunAtMs ?? status?.nextRunAtMs;
  const scopedRunningCount = summary?.runningCount ?? null;
  const legacySchedulerRunning = summary === null && status?.running === true;

  // Disabled jobs are hidden behind a [view disabled] toggle by default
  // so the scheduled-tasks list reads as "what's actually firing".
  // The dropdown "disabled" option overrides this (it's an explicit
  // request to see only disabled jobs).
  const [showDisabled, setShowDisabled] = useState(false);

  // Filtered jobs (client-side for responsiveness). We compute the
  // search/sort-filtered list once, then split by enabled state so the
  // render layer can show enabled + disabled independently.
  const searchFiltered = useMemo(() => {
    let list = scopedJobs;
    if (query) {
      const q = query.toLowerCase();
      list = list.filter(
        (j) =>
          j.name.toLowerCase().includes(q) ||
          j.description?.toLowerCase().includes(q) ||
          j.agentId?.toLowerCase().includes(q),
      );
    }
    return list;
  }, [query, scopedJobs]);

  const enabledJobs = useMemo(() => searchFiltered.filter((j) => j.enabled), [searchFiltered]);
  const disabledJobs = useMemo(() => searchFiltered.filter((j) => !j.enabled), [searchFiltered]);

  // The "primary" list the main section renders -- driven by the
  // dropdown filter. `disabledJobs` below is always the full set of
  // disabled-and-search-matching jobs so the expander count is stable.
  const filteredJobs = useMemo(() => {
    if (enabledFilter === "enabled") return enabledJobs;
    if (enabledFilter === "disabled") return disabledJobs;
    return enabledJobs; // "all" == show enabled up top, disabled behind the toggle
  }, [enabledFilter, enabledJobs, disabledJobs]);

  // The toggle only makes sense when disabled jobs aren't the primary
  // list (i.e. the dropdown isn't already filtered to "disabled").
  const showDisabledToggle = enabledFilter !== "disabled" && disabledJobs.length > 0;

  const refresh = useCallback(() => {
    loadJobs({ query, enabled: enabledFilter, sortBy, sortDir });
    loadStatus();
  }, [loadJobs, loadStatus, query, enabledFilter, sortBy, sortDir]);

  // Handlers
  const handleCreate = () => {
    if (createJobGuard.disabled) return;
    setEditingJob(null);
    setCloneSource(null);
    setFormOpen(true);
  };

  const handleEdit = (job: CronJob) => {
    setEditingJob(job);
    setCloneSource(null);
    setFormOpen(true);
  };

  const handleClone = (job: CronJob) => {
    if (createJobGuard.disabled) return;
    setEditingJob(null);
    setCloneSource(job);
    setFormOpen(true);
  };

  const handleFormSubmit = async (payload: Record<string, unknown>) => {
    const createProjectId = editingJob
      ? null
      : projectsEnabled
        ? requireProjectId()
        : lastProjectId;
    if (!editingJob && (createJobGuard.disabled || !createProjectId)) return;

    setBusy(true);
    try {
      if (editingJob) {
        await updateJob(editingJob.id, payload);
        toast.success(`Updated "${payload.name ?? editingJob.name}"`);
      } else {
        const created = await addJob(payload);
        if (projectsEnabled && created && createProjectId) {
          await registerProjectEntityCreated(
            gw,
            "scheduled_task",
            created.id,
            [createProjectId],
          );
        }
        toast.success(`Created "${payload.name}"`);
      }
      setFormOpen(false);
      setEditingJob(null);
      setCloneSource(null);
      refresh();
    } catch (e) {
      toast.error(e?.message ?? "Operation failed");
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (job: CronJob, enabled: boolean) => {
    try {
      await updateJob(job.id, { enabled });
      refresh();
    } catch {
      toast.error("Failed to toggle job");
    }
  };

  const handleRun = async (job: CronJob) => {
    try {
      await runJob(job.id);
      toast.success(`Triggered "${job.name}"`);
      setTimeout(refresh, 2000);
    } catch {
      toast.error("Failed to run job");
    }
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    // Close the dialog first so Radix can clean up body styles,
    // then perform the async delete + refresh.
    setDeleteTarget(null);
    removeJob(target.id).then(
      async () => {
        if (projectsEnabled) await registerProjectEntityDeleted(gw, "scheduled_task", target.id).catch(() => undefined);
        toast.success(`Deleted "${target.name}"`); refresh();
      },
      () => { toast.error("Failed to delete job"); },
    );
  };

  const handleShowRuns = (job: CronJob) => {
    setRunsJobId(job.id);
    setRunsJobName(job.name);
    setView("runs");
  };

  const agentList = useMemo(
    () => agents.map((a) => ({ id: a.id, name: a.name ?? a.id })),
    [agents],
  );

  const formEditingJob = editingJob; // only non-null for true edits (not clones)
  const selectedProjectName = selectedProject?.name ?? "the selected project";
  const scopeCopy = projectsEnabled
    ? allProjects
      ? "across all projects"
      : `in ${selectedProjectName}`
    : "on this installation";
  const scheduledLead =
    "Work that runs itself on a timetable you set, like a daily summary or a weekly tidy-up, "
    + "so it happens without you asking.";
  const pageDescription = loading
    ? `${scheduledLead} Checking scheduled jobs ${scopeCopy}…`
    : `${scheduledLead} ${scopedTotal} scheduled ${scopedTotal === 1 ? "job" : "jobs"} ${scopeCopy}; ${enabledCount} active.`;
  const hasScopedJobs = scopedTotal > 0;
  const emptyTitle = query
    ? "No jobs match your search"
    : enabledFilter === "disabled"
      ? "No paused scheduled jobs"
      : hasScopedJobs
        ? "No active scheduled jobs"
        : projectsEnabled && !allProjects
          ? `No scheduled jobs in ${selectedProjectName}`
          : "No scheduled jobs yet";
  const emptyDescription = query
    ? undefined
    : hasScopedJobs
      ? "Change the status filter or view the paused jobs below."
      : projectsEnabled && !allProjects
        ? "Create one for this project, or choose All projects from the project menu to check elsewhere."
        : "Schedule any agent to run on a recurring cron or interval.";

  return (
    <PageShell
      // No tab strip: the page has one view, so a strip whose only tab was a
      // non-interactive "Scheduled" label was a row of chrome saying the title
      // again. Its controls belong beside the title, the standard page layout.
      pageHeader={
        <PageHeader
          icon={Clock}
          title="Scheduled Jobs"
          description={pageDescription}
          titleAction={(
            <AssistExplainButton
              prompt="Explain what scheduled jobs are in Easy: how a schedule is set, what happens when one fires, and how I check whether last night's run worked."
              title="Help with scheduled jobs"
            />
          )}
          actions={
            <>
              {view === "list" ? (
                <ProjectActionGuardTooltip reason={createJobGuard.reason}>
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 gap-1.5 px-3 text-xs"
                    onClick={handleCreate}
                    disabled={createJobGuard.disabled}
                  >
                    <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
                    New job
                  </Button>
                </ProjectActionGuardTooltip>
              ) : null}
            </>
          }
        />
      }
    >
      {view === "list" && (
        <div className="mb-4 flex flex-wrap items-center gap-2 sm:gap-3">
          {!loading && (
            <span className="hidden whitespace-nowrap text-xs tabular-nums text-muted-foreground md:inline">
              <span className="font-semibold text-foreground">{enabledCount}</span> active
              <span className="mx-1.5 text-border">·</span>
              {scopedTotal} total
            </span>
          )}

          <div className="hidden flex-1 md:block" />

          <button
            type="button"
            onClick={() => setShowFilters(!showFilters)}
            className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors ${
              showFilters ? "bg-brand-icon/20 text-brand-icon" : "bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20"
            }`}
            title="Filters"
            aria-label="Filters"
          >
            <SlidersHorizontal aria-hidden="true" className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={refresh}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-icon/10 text-brand-icon transition-colors hover:bg-brand-icon/20"
            title="Refresh"
            aria-label="Refresh"
          >
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      )}
      {/* Filters bar */}
      {view === "list" && showFilters && (
        <div className="flex items-center gap-3 pb-4 flex-wrap">
          <Select value={enabledFilter} onValueChange={(v) => setEnabledFilter(v as typeof enabledFilter)}>
            <SelectTrigger className="w-[120px] h-8 text-xs">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              {/* The values are the API's; the words are the person's. */}
              <SelectItem value="enabled">Active</SelectItem>
              <SelectItem value="disabled">Paused</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sortBy} onValueChange={(v) => setSortBy(v as typeof sortBy)}>
            <SelectTrigger className="w-[140px] h-8 text-xs">
              <SelectValue placeholder="Sort by" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="nextRunAtMs">Next run</SelectItem>
              <SelectItem value="updatedAtMs">Last updated</SelectItem>
              <SelectItem value="name">Name</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sortDir} onValueChange={(v) => setSortDir(v as typeof sortDir)}>
            <SelectTrigger className="w-[100px] h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="asc">Asc</SelectItem>
              <SelectItem value="desc">Desc</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={refresh}>
            Apply
          </Button>
        </div>
      )}

      {view === "list" &&
        (scopedNextRunAtMs || (scopedRunningCount ?? 0) > 0 || legacySchedulerRunning) && (
        <div className="flex items-center gap-3 pb-4 text-xs text-muted-foreground">
          {scopedNextRunAtMs && (
            <span className="inline-flex items-center gap-1.5">
              <Clock aria-hidden="true" className="h-3.5 w-3.5 text-brand-icon" />
              Next run <TimeText ms={scopedNextRunAtMs} />
            </span>
          )}
          {(scopedRunningCount ?? 0) > 0 && (
            <Badge variant="running" className="text-[10px]">
              {scopedRunningCount} {scopedRunningCount === 1 ? "job" : "jobs"} running
            </Badge>
          )}
          {legacySchedulerRunning && (
            <Badge variant="running" className="text-[10px]">
              Scheduler running
            </Badge>
          )}
        </div>
      )}

      {error && (
        <Notice tone="danger" accent className="mb-4">
          <NoticeText>{error}</NoticeText>
        </Notice>
      )}

      {view === "list" ? (
        <>
          {loading && filteredJobs.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-12 text-center text-sm text-muted-foreground shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
              Loading scheduled jobs…
            </div>
          ) : filteredJobs.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-16 px-6 text-center space-y-4 shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
              <div className="mx-auto w-14 h-14 rounded-full bg-brand-icon/10 text-brand-icon flex items-center justify-center">
                <Clock aria-hidden="true" className="h-7 w-7" strokeWidth={2} />
              </div>
              <div>
                <p className="text-[15px] font-bold text-foreground">
                  {emptyTitle}
                </p>
                {emptyDescription && (
                  <p className="text-[13px] text-muted-foreground mt-1">
                    {emptyDescription}
                  </p>
                )}
              </div>
              {!query && !hasScopedJobs && (
                <ProjectActionGuardTooltip reason={createJobGuard.reason}>
                  <button
                    type="button"
                    onClick={handleCreate}
                    disabled={createJobGuard.disabled}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm disabled:pointer-events-none disabled:opacity-50"
                  >
                    <Plus className="h-4 w-4" strokeWidth={2.5} />
                    {projectsEnabled && !allProjects
                      ? "Create a scheduled job"
                      : "Create your first scheduled job"}
                  </button>
                </ProjectActionGuardTooltip>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {filteredJobs.map((job) => (
                <CronJobRow
                  key={job.id}
                  job={job}
                  onToggle={(enabled) => handleToggle(job, enabled)}
                  onRun={() => handleRun(job)}
                  onEdit={() => handleEdit(job)}
                  onClone={() => handleClone(job)}
                  cloneDisabled={createJobGuard.disabled}
                  cloneDisabledReason={createJobGuard.reason}
                  onRequestDelete={() => setDeleteTarget(job)}
                  onShowRuns={() => handleShowRuns(job)}
                />
              ))}
            </div>
          )}

          {hasMore && (
            <div className="pt-4 text-center">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={loading}
                onClick={() => loadJobs({
                  offset: jobs.length,
                  append: true,
                })}
              >
                {loading ? "Loading…" : `Load more (${Math.max(0, total - jobs.length)} remaining)`}
              </Button>
            </div>
          )}

          {/* Disabled-jobs expander. Hidden when the user has explicitly
              filtered to "disabled" (the main list already shows them)
              or when no disabled jobs match the search. */}
          {showDisabledToggle && (
            <div className="pt-4">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                onClick={() => setShowDisabled((v) => !v)}
              >
                {showDisabled
                  ? <SlidersHorizontal className="w-3 h-3 rotate-90" />
                  : <SlidersHorizontal className="w-3 h-3" />}
                {showDisabled ? "Hide" : "View"} {disabledJobs.length} paused
              </button>

              {showDisabled && (
                <div className="mt-3 space-y-2 opacity-80">
                  {disabledJobs.map((job) => (
                    <CronJobRow
                      key={job.id}
                      job={job}
                      onToggle={(enabled) => handleToggle(job, enabled)}
                      onRun={() => handleRun(job)}
                      onEdit={() => handleEdit(job)}
                      onClone={() => handleClone(job)}
                      cloneDisabled={createJobGuard.disabled}
                      cloneDisabledReason={createJobGuard.reason}
                      onRequestDelete={() => setDeleteTarget(job)}
                      onShowRuns={() => handleShowRuns(job)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Global run history link */}
          {filteredJobs.length > 0 && (
            <div className="pt-4 text-center">
              <Button
                variant="ghost"
                size="sm"
                className="text-xs gap-1"
                onClick={() => { setRunsJobId(null); setRunsJobName(undefined); setView("runs"); }}
              >
                <Clock className="w-3.5 h-3.5" />
                View all run history
              </Button>
            </div>
          )}

          {/* Flow-embedded cron triggers (read-only here, managed on /manage/flows) */}
          <FlowTriggersSection />
        </>
      ) : (
        <CronRunHistory
          jobId={runsJobId}
          jobName={runsJobName}
          loadRuns={loadRuns}
          onBack={() => setView("list")}
          highlightTs={deepLinkRunTs ? Number(deepLinkRunTs) : undefined}
        />
      )}

      {/* Form sheet -- only mount when open to prevent stale Radix overlay */}
      {formOpen && (
        <CronJobForm
          open={formOpen}
          onClose={() => { setFormOpen(false); setEditingJob(null); setCloneSource(null); }}
          onSubmit={handleFormSubmit}
          editingJob={formEditingJob}
          cloneSource={formEditingJob ? null : cloneSource}
          agents={agentList}
          busy={busy}
          runtimeTimezone={status?.timezone}
        />
      )}

      {/* Delete confirmation -- lives at page level so it survives the row
          unmounting when the job list refreshes after deletion */}
      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scheduled job</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete "{deleteTarget?.name}"? This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}
