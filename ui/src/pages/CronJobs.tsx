import { useCallback, useState, useMemo } from "react";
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
import type { CronJob } from "@/components/cron/cron-utils";

type View = "list" | "runs";

export default function CronJobs() {
  const {
    jobs, total, loading, error, status,
    loadJobs, loadStatus, addJob, updateJob, removeJob, runJob, loadRuns,
  } = useCronJobs();
  const agents = useAgentList();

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

  // Subtitle
  const enabledCount = status?.enabledCount ?? jobs.filter((j) => j.enabled).length;
  usePageSubtitle(`${total} jobs, ${enabledCount} enabled`);

  // Disabled jobs are hidden behind a [view disabled] toggle by default
  // so the scheduled-tasks list reads as "what's actually firing".
  // The dropdown "disabled" option overrides this (it's an explicit
  // request to see only disabled jobs).
  const [showDisabled, setShowDisabled] = useState(false);

  // Filtered jobs (client-side for responsiveness). We compute the
  // search/sort-filtered list once, then split by enabled state so the
  // render layer can show enabled + disabled independently.
  const searchFiltered = useMemo(() => {
    let list = jobs;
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
  }, [jobs, query]);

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
        await addJob(payload);
        toast.success(`Created "${payload.name}"`);
      }
      setFormOpen(false);
      setEditingJob(null);
      setCloneSource(null);
      refresh();
    } catch (e: any) {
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
      () => { toast.success(`Deleted "${target.name}"`); refresh(); },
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
    <PageShell
      stickyHeader={
        <div className="flex items-center gap-3 py-3">
          {view === "list" ? (
            <>
              <div className="relative flex-1 max-w-sm">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search jobs..."
                  className="pl-9 h-9"
                />
              </div>

              <Button
                variant={showFilters ? "secondary" : "ghost"}
                size="icon"
                className="h-9 w-9"
                onClick={() => setShowFilters(!showFilters)}
              >
                <SlidersHorizontal className="w-4 h-4" />
              </Button>

              <Button variant="ghost" size="icon" className="h-9 w-9" onClick={refresh} title="Refresh">
                <RefreshCw className="w-4 h-4" />
              </Button>

              <Button size="sm" className="gap-1.5" onClick={handleCreate}>
                <Plus className="w-4 h-4" />
                New job
              </Button>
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
          <Select value={enabledFilter} onValueChange={(v) => setEnabledFilter(v as any)}>
            <SelectTrigger className="w-[120px] h-8 text-xs">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="enabled">Enabled</SelectItem>
              <SelectItem value="disabled">Disabled</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sortBy} onValueChange={(v) => setSortBy(v as any)}>
            <SelectTrigger className="w-[140px] h-8 text-xs">
              <SelectValue placeholder="Sort by" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="nextRunAtMs">Next run</SelectItem>
              <SelectItem value="updatedAtMs">Last updated</SelectItem>
              <SelectItem value="name">Name</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sortDir} onValueChange={(v) => setSortDir(v as any)}>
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

      {/* Status summary */}
      {view === "list" && status && (
        <div className="flex items-center gap-3 pb-4 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Clock className="w-3.5 h-3.5" />
            {status.enabledCount} enabled / {status.jobCount} total
          </span>
          {status.nextRunAtMs && (
            <span>
              Next run: {new Date(status.nextRunAtMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
          {status.running && (
            <Badge variant="outline" className="text-blue-600 text-[10px]">Scheduler running</Badge>
          )}
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="rounded-lg border border-destructive/50 bg-destructive/5 p-3 mb-4 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Main content */}
      {view === "list" ? (
        <>
          {loading && filteredJobs.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">Loading scheduled jobs...</div>
          ) : filteredJobs.length === 0 ? (
            <div className="py-12 text-center space-y-3">
              <Clock className="w-10 h-10 mx-auto text-muted-foreground/50" />
              <p className="text-sm text-muted-foreground">
                {query ? "No jobs match your search" : "No scheduled jobs yet"}
              </p>
              {!query && (
                <Button size="sm" variant="outline" className="gap-1.5" onClick={handleCreate}>
                  <Plus className="w-4 h-4" />
                  Create your first scheduled job
                </Button>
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
