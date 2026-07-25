import { useCallback, useEffect, useState, useMemo } from "react";
import { useParams } from "react-router-dom";
import {
  Plus, RefreshCw, Search, Clock, SlidersHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import PageShell from "@/components/PageShell";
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
import {
  reconcileProjectEntities,
  registerProjectEntityCreated,
  registerProjectEntityDeleted,
} from "@/monitors/projects";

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
    "edited or cloned here. The assistant manages both kinds; describe the timing in plain words.",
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
  const {
    jobs, total, loading, error, status,
    loadJobs, loadStatus, addJob, updateJob, removeJob, runJob, loadRuns,
  } = useCronJobs();
  const agents = useAgentList();
  const gw = useGateway();
  const { enabled: projectsEnabled, selectedProjectId } = useProject();
  const projectLinks = useProjectLinks("scheduled_task");

  useEffect(() => {
    if (!projectsEnabled || gw.status !== "connected" || jobs.length === 0) return;
    void reconcileProjectEntities(gw, "scheduled_task", jobs.map((job) => job.id)).catch(() => undefined);
  }, [gw, jobs, projectsEnabled]);

  const projectJobs = useMemo(
    () => projectsEnabled
      ? jobs.filter((job) => isEntityInProject(projectLinks, job.id, selectedProjectId))
      : jobs,
    [jobs, projectLinks, projectsEnabled, selectedProjectId],
  );

  // Filters
  const [query, setQuery] = useState("");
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
  const scopedTotal = projectsEnabled ? projectJobs.length : total;
  const enabledCount = projectsEnabled
    ? projectJobs.filter((job) => job.enabled).length
    : status?.enabledCount ?? jobs.filter((j) => j.enabled).length;
  usePageSubtitle(`${scopedTotal} jobs, ${enabledCount} enabled`);

  // Disabled jobs are hidden behind a [view disabled] toggle by default
  // so the scheduled-tasks list reads as "what's actually firing".
  // The dropdown "disabled" option overrides this (it's an explicit
  // request to see only disabled jobs).
  const [showDisabled, setShowDisabled] = useState(false);

  // Filtered jobs (client-side for responsiveness). We compute the
  // search/sort-filtered list once, then split by enabled state so the
  // render layer can show enabled + disabled independently.
  const searchFiltered = useMemo(() => {
    let list = projectJobs;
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
  }, [projectJobs, query]);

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
    setEditingJob(null);
    setCloneSource(job);
    setFormOpen(true);
  };

  const handleFormSubmit = async (payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      if (editingJob) {
        await updateJob(editingJob.id, payload);
        toast.success(`Updated "${payload.name ?? editingJob.name}"`);
      } else {
        const created = await addJob(payload);
        if (projectsEnabled && created) {
          await registerProjectEntityCreated(gw, "scheduled_task", created.id, [selectedProjectId]);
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

  return (
    <PageShell maxWidth="full"
      stickyHeader={
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 py-3">
          {view === "list" ? (
            <>
              <div className="relative flex-1 min-w-0 sm:min-w-[280px] max-w-xl">
                <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-icon" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search jobs..."
                  className="w-full h-11 rounded-full border border-border bg-card pl-11 pr-4 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20"
                />
              </div>

              {status && (
                <span className="hidden md:inline text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                  <span className="text-foreground font-semibold">{status.enabledCount}</span> enabled
                  <span className="mx-1.5 text-border">·</span>
                  {status.jobCount} total
                </span>
              )}

              <div className="hidden md:block flex-1" />

              <button
                type="button"
                onClick={() => setShowFilters(!showFilters)}
                className={`shrink-0 inline-flex items-center justify-center w-10 h-10 rounded-full transition-colors ${
                  showFilters ? "bg-brand-icon/20 text-brand-icon" : "bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20"
                }`}
                title="Filters"
                aria-label="Filters"
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={refresh}
                className="shrink-0 inline-flex items-center justify-center w-10 h-10 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors"
                title="Refresh"
                aria-label="Refresh"
              >
                <RefreshCw className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={handleCreate}
                className="shrink-0 inline-flex items-center gap-2 px-3 sm:px-5 h-10 sm:h-auto sm:py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
                aria-label="New job"
              >
                <Plus className="h-4 w-4" strokeWidth={2.5} />
                <span className="hidden sm:inline">New job</span>
                <span className="sm:hidden">New</span>
              </button>
            </>
          ) : (
            <span />
          )}
        </div>
      }
    >
      {/* Filters bar */}
      {view === "list" && showFilters && (
        <div className="flex items-center gap-3 pb-4 flex-wrap">
          <Select value={enabledFilter} onValueChange={(v) => setEnabledFilter(v as typeof enabledFilter)}>
            <SelectTrigger className="w-[120px] h-8 text-xs">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="enabled">Enabled</SelectItem>
              <SelectItem value="disabled">Disabled</SelectItem>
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

      {view === "list" && status && (status.nextRunAtMs || status.running) && (
        <div className="flex items-center gap-3 pb-4 text-xs text-muted-foreground">
          {status.nextRunAtMs && (
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-brand-icon" />
              Next run <TimeText ms={status.nextRunAtMs} />
            </span>
          )}
          {status.running && (
            <Badge variant="running" className="text-[10px]">Scheduler running</Badge>
          )}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 mb-4 text-sm text-destructive">
          {error}
        </div>
      )}

      {view === "list" ? (
        <>
          {loading && filteredJobs.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-12 text-center text-sm text-muted-foreground shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
              Loading scheduled jobs...
            </div>
          ) : filteredJobs.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-16 px-6 text-center space-y-4 shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
              <div className="mx-auto w-14 h-14 rounded-full bg-brand-icon/10 text-brand-icon flex items-center justify-center">
                <Clock className="h-7 w-7" strokeWidth={2} />
              </div>
              <div>
                <p className="text-[15px] font-bold text-foreground">
                  {query ? "No jobs match your search" : "No scheduled jobs yet"}
                </p>
                {!query && (
                  <p className="text-[13px] text-muted-foreground mt-1">
                    Schedule any agent to run on a recurring cron or interval.
                  </p>
                )}
              </div>
              {!query && (
                <button
                  type="button"
                  onClick={handleCreate}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors shadow-sm"
                >
                  <Plus className="h-4 w-4" strokeWidth={2.5} />
                  Create your first scheduled job
                </button>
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
                  onRequestDelete={() => setDeleteTarget(job)}
                  onShowRuns={() => handleShowRuns(job)}
                />
              ))}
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
                {showDisabled ? "Hide" : "View"} {disabledJobs.length} disabled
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
          agents={agentList}
          busy={busy}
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
