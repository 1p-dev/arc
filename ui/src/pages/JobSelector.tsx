import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { VIEW_BY_SLUG, jobsViewRoute, type JobListView } from "@/lib/job-routes";
import { Archive, Briefcase, CheckCheck, ChevronLeft, ChevronRight, Coffee, PartyPopper, Search, Sparkles } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useJobList, useJobsApi, type JobSummary, type ListJobsParams } from "@/gateway/jobsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { Card } from "@/components/ui/card";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { deriveJobState, isActiveJobStateKey, isActuallyRunning } from "@/lib/jobState";
import { JobStateBadge } from "@/components/JobStateBadge";
import { useProject } from "@/contexts/ProjectContext";
import { ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { JOBS_READ_LIMIT, jobsKind } from "@/components/projects/add-existing-kinds";
import { useAddExisting } from "@/components/projects/AddExistingSheet";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";

/*
 * Jobs list — Figma `Desktop JOBS / All-jobs` frame.
 *
 * Filter tabs:  All  /  Working now  /  Paused  /  Completed  /  Archived
 *
 * Layout when "All" filter active AND there are active jobs:
 *   Two-column split.
 *     LEFT  — "ACTIVE NOW"  → full job cards with description, chips, agents
 *     RIGHT — "RECENT"      → compact cards (title + age + small agent stack)
 *
 * Layout otherwise:
 *   Single column — full job cards.
 *
 * The server-side index already supports `status` filtering, so we only
 * apply the "working now" vs "paused" subdivision client-side (both are
 * `status: "active"` on the server; we split by `counts.runsActive > 0`).
 */

const PAGE_SIZE = 10;

type FilterKey = JobListView;

const filterTabs: Array<{ key: FilterKey; label: string }> = [
  // "All" is the default landing view. "Active" is the live roll-up (working
  // jobs plus anything needing the operator); "Needs input" isolates the
  // actionable subset. There is deliberately NO separate "Working now" tab --
  // it would just be Active minus Needs input, which reads as a duplicate of
  // Active. (The "working" view still exists server-side for counts.)
  { key: "all",         label: "All" },
  { key: "active",      label: "Active" },
  { key: "needs_input", label: "Needs input" },
  { key: "paused",      label: "Paused" },
  { key: "completed",   label: "Completed" },
  // Split from Completed: jobs that finished but with task failures
  // (deriveJobState's `completed_with_failures`). Each completed job
  // lands in exactly one of the two terminal tabs.
  { key: "failed",      label: "Failed" },
  { key: "cancelled",   label: "Cancelled" },
  { key: "archived",    label: "Archived" },
];

const filterKeys = new Set<FilterKey>(filterTabs.map((tab) => tab.key));

function isFilterKey(value: string | null | undefined): value is FilterKey {
  return value != null && filterKeys.has(value as FilterKey);
}


function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// Job state derivation (working / needs_input / paused / completed / archived)
// is computed server-side now (job.list `view` + `counts`) and shared with the
// detail page via lib/jobState.ts. <JobStateBadge> renders it per card;
// isActuallyRunning is used here only for the "All" two-column split.

function AgentAvatarStack({
  agentIds,
  agentMap,
  size = "md",
}: {
  agentIds: string[];
  agentMap: Map<string, AgentEntry>;
  size?: "sm" | "md";
}) {
  const navigate = useNavigate();
  if (agentIds.length === 0) return null;
  const dim = size === "sm" ? "w-8 h-8 rounded-lg" : "w-12 h-12 rounded-xl";
  const fontSize = size === "sm" ? "text-[10px]" : "text-base";
  const max = size === "sm" ? 3 : 5;
  return (
    <div className="flex items-end -space-x-3 shrink-0">
      {agentIds.slice(0, max).map((id) => {
        const agent = agentMap.get(id);
        const avatarUrl = getAgentAvatarUrl(agent ?? { id });
        return (
          <div
            key={id}
            role="button"
            tabIndex={0}
            className={`${dim} border-2 border-card bg-muted flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-primary/40 hover:z-10 transition-all cursor-pointer shrink-0`}
            title={agent?.name ?? id}
            onClick={(e) => { e.stopPropagation(); navigate(`/agents/${id}`); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); navigate(`/agents/${id}`); } }}
          >
            <img src={avatarUrl} alt={agent?.name ?? id} className="w-full h-full object-cover" />
          </div>
        );
      })}
      {agentIds.length > max && (
        <div className={`${dim} border-2 border-card bg-muted flex items-center justify-center shrink-0`}>
          <span className="text-[10px] font-semibold text-muted-foreground">+{agentIds.length - max}</span>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Status chips (job count badges)                                    */
/* ------------------------------------------------------------------ */

function statusChip(label: string, tone: "idle" | "running" | "done" | "active" | "failed") {
  // Each tone maps to a token from figma-tokens.css. The hsl(var/0.15)
  // background + hsl(var) text gives a consistent soft-tinted chip
  // matching the Figma JOBS frame (gray "1 run", blue "6 tasks",
  // green "6 done", cyan "1 active").
  const styles: Record<typeof tone, string> = {
    idle:    "bg-[hsl(var(--status-idle)/0.12)] text-[hsl(var(--status-idle))]",
    running: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]",
    done:    "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]",
    active:  "bg-[hsl(var(--status-active)/0.12)] text-[hsl(var(--status-active))]",
    failed:  "bg-destructive/15 text-destructive",
  };
  return (
    <span className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${styles[tone]}`}>
      {label}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Cards                                                              */
/* ------------------------------------------------------------------ */

function FullJobCard({ job, agentMap, onOpen }: { job: JobSummary; agentMap: Map<string, AgentEntry>; onOpen: () => void }) {
  const ts = job.updatedAt || job.createdAt;
  const desc = job.shortDescription?.trim();
  // Active jobs get the shared rotating border in the job type colour (blue),
  // matching how they read on the Active page.
  const active = isActiveJobStateKey(deriveJobState(job).key);
  return (
    <button onClick={onOpen} className="w-full text-left group">
      <Card
        className={`p-4 transition-all ${active ? "automation-glow border-transparent" : "hover:border-primary/40 hover:shadow-sm"}`}
        style={active ? ({ ["--auto-glow"]: "var(--job)" } as CSSProperties) : undefined}
      >
        {/* Row 1: title + state badge + time */}
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-sm font-semibold text-foreground truncate flex-1">{job.title}</span>
          <JobStateBadge job={job} />
          {ts && <span className="text-xs text-muted-foreground shrink-0">{relativeTime(ts)}</span>}
        </div>
        {/* Row 2: description + status chips + agent stack */}
        {(desc || (job.counts && (job.counts.tasks > 0 || job.counts.runs > 0)) || (job.agents && job.agents.length > 0)) && (
          <div className="flex gap-4 mt-2 ml-5">
            <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
              {desc && (
                <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">{desc}</p>
              )}
              {job.counts && (job.counts.tasks > 0 || job.counts.runs > 0) && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {job.counts.runs > 0 && statusChip(`${job.counts.runs} run${job.counts.runs !== 1 ? "s" : ""}`, "idle")}
                  {job.counts.tasks > 0 && statusChip(`${job.counts.tasks} task${job.counts.tasks !== 1 ? "s" : ""}`, "running")}
                  {job.counts.tasksDone > 0 && statusChip(`${job.counts.tasksDone} done`, "done")}
                  {job.counts.runsActive > 0 && statusChip(`${job.counts.runsActive} active`, "active")}
                  {job.counts.tasksFailed > 0 && statusChip(`${job.counts.tasksFailed} failed`, "failed")}
                </div>
              )}
            </div>
            {job.agents && job.agents.length > 0 && (
              <div className="flex items-end shrink-0">
                <AgentAvatarStack agentIds={job.agents} agentMap={agentMap} />
              </div>
            )}
          </div>
        )}
      </Card>
    </button>
  );
}

function CompactJobCard({ job, agentMap, onOpen }: { job: JobSummary; agentMap: Map<string, AgentEntry>; onOpen: () => void }) {
  const ts = job.updatedAt || job.createdAt;
  const desc = job.shortDescription?.trim();
  const active = isActiveJobStateKey(deriveJobState(job).key);
  return (
    <button onClick={onOpen} className="w-full text-left group">
      <Card
        className={`p-3 transition-all ${active ? "automation-glow border-transparent" : "hover:border-primary/40 hover:shadow-sm"}`}
        style={active ? ({ ["--auto-glow"]: "var(--job)" } as CSSProperties) : undefined}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-sm font-semibold text-foreground truncate flex-1">{job.title}</span>
              <JobStateBadge job={job} />
              {ts && <span className="text-[11px] text-muted-foreground shrink-0">{relativeTime(ts)}</span>}
            </div>
            {desc && (
              <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed mt-1">{desc}</p>
            )}
          </div>
          {job.agents && job.agents.length > 0 && (
            <AgentAvatarStack agentIds={job.agents} agentMap={agentMap} size="sm" />
          )}
        </div>
      </Card>
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                               */
/* ------------------------------------------------------------------ */

export default function JobSelector() {
  const { ready } = useProject();
  if (!ready) {
    return (
      <PageShell>
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedJobSelector />;
}

function ResolvedJobSelector() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { query: search } = useHeaderSearch();
  const { data: agentsData } = useAgentsMonitor();
  const {
    enabled: projectsEnabled,
    allProjects,
    scopeProjectId: projectId,
  } = useProject();
  const agentMap = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agentsData?.agents ?? []) map.set(agent.id, agent);
    return map;
  }, [agentsData]);

  // The view comes from the path. `?view=` is the old form and still works --
  // it is redirected below rather than read here, so there is one source.
  const { view: viewSlug } = useParams();
  const routedView = viewSlug ? VIEW_BY_SLUG.get(viewSlug) : undefined;
  const filter: FilterKey = isFilterKey(routedView) ? routedView : "all";
  const [page, setPage] = useState(0);

  // Old links used /jobs?view=<key>. They are in chat transcripts and skills,
  // so they redirect to the path form rather than breaking. Replace, not push:
  // the query form should not sit in history behind the route it became.
  const legacyView = searchParams.get("view");

  // A push, not a replace: switching tabs is navigation, so Back returns to
  // the tab you came from instead of leaving the page entirely.
  const selectFilter = useCallback((nextFilter: FilterKey) => {
    const query = searchParams.toString();
    navigate(`${jobsViewRoute(nextFilter)}${query ? `?${query}` : ""}`);
    setPage(0);
  }, [navigate, searchParams]);

  // Reset page when search query changes
  const prevSearchRef = useRef(search);
  useEffect(() => {
    if (prevSearchRef.current !== search) {
      prevSearchRef.current = search;
      setPage(0);
    }
  }, [search]);
  useEffect(() => setPage(0), [filter, projectId]);

  // "Has user narrowed from the default landing view?" -- used to choose
  // between the no-jobs empty state and the no-results-for-this-filter
  // empty state. Default is now "all", so anything other than that
  // (or any search) counts as a narrowing.
  const hasFilters = !!(search || filter !== "all");

  // Main list query. The server filters by the derived `view`, paginates, and
  // returns the per-tab counts in one round-trip, so the page no longer pulls
  // the whole job list to derive states/counts client-side.
  const listParams: ListJobsParams = useMemo(
    () => ({
      view: filter,
      search: search || undefined,
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
      ...(projectId ? { projectId } : {}),
    }),
    [filter, page, projectId, search],
  );
  const { jobs, total, counts, loading, refresh } = useJobList(listParams);
  // Jobs have no New of their own (an agent starts one), so the empty state offers Add existing alone. The
  // read is the one the Project page's Jobs section makes; the list is read again once one is moved here.
  const jobsApi = useJobsApi();
  const existingJobs = useMemo(
    () => jobsKind((search) => jobsApi.listJobsPaged({ limit: JOBS_READ_LIMIT, ...(search ? { search } : {}) })),
    [jobsApi],
  );
  const addExisting = useAddExisting(existingJobs, {
    onAdded: () => void refresh(),
    // No New here: focus goes to the strip of views when the empty state has gone.
    returnFocus: () => document.querySelector<HTMLElement>("[data-page-shell-sticky-header] button"),
  });
  // The sheet stands beside the page in every branch below, at one place in the tree, so a list that reloads
  // (the poll, a job's events, the read after adding) or fills keeps it open with what is ticked and refused.
  const withSheet = (shell: ReactNode) => <>{shell}{addExisting.sheet}</>;

  // Per-tab counts straight from the server (computed over the full set with
  // the same classification as the page filter). Drives the "(N)" suffix and
  // mutes empty tabs. Falls back to zeros until the first response lands.
  const tabCounts: Record<FilterKey, number> = counts ?? {
    active: 0, all: 0, working: 0, needs_input: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, archived: 0,
  };

  // Hide tabs whose count is 0 to keep the bar tight. Exceptions:
  // - the currently-selected tab stays so the operator isn't yanked off
  //   their context if a poll empties their view mid-session;
  // - "Active" and "All" stay as anchor tabs so the bar never collapses
  //   to nothing on a sparsely-populated database.
  const visibleTabs = filterTabs.filter((tab) =>
    tabCounts[tab.key] > 0
    || tab.key === filter
    || tab.key === "active"
    || tab.key === "all"
  );

  // The page is already server-filtered to the active view.
  const visibleJobs = jobs;

  // Two-column "All" view: split the (updatedAt-desc) page into "active now"
  // and recent others. A running job is updated within 15min
  // (isActuallyRunning), so it always sorts to the top — page 1 reliably holds
  // every running job, which makes splitting the page correct here.
  const activeNow = useMemo(
    () => (filter === "all" ? jobs.filter(isActuallyRunning) : []),
    [jobs, filter],
  );
  const recentForRightColumn = useMemo(() => {
    if (filter !== "all") return [];
    const activeIds = new Set(activeNow.map((j) => j.id));
    return jobs.filter((j) => !activeIds.has(j.id)).slice(0, 6);
  }, [filter, jobs, activeNow]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // The strip's "N jobs" label. counts[view] IS the view's total on the server
  // (same query, one pass), so the carried counts give the right number the
  // moment a tab is clicked -- `total` alone drops to 0 for the round-trip,
  // which unmounted the label and shifted the strip.
  const headlineTotal = counts ? tabCounts[filter] : total;
  const pageHeader = (
    <PageHeader
      icon={Briefcase}
      title="Jobs"
      description="Background work that runs itself: you hand over a piece of work, a team of agents plans it, does it and reports back, and you can leave it to get on with it."
      titleAction={(
        <AssistExplainButton
          prompt="Explain what jobs are in Player One: what runs a job, how the team of agents behind one works, and when I should start one instead of just asking in chat."
          title="Help with jobs"
        />
      )}
    />
  );
  const stickyHeader = (
    <ResponsiveTabHeader
      // A view route (/jobs/view/<slug>) carries its own way back to the bare
      // list at every width, as the top bar did for every /jobs/ path
      // (private-repo/1p/plans/ui-shell/, B1 as overturned); /jobs itself has nowhere to go
      // back to.
      leading={viewSlug ? <PageBackButton to="/jobs" label="Back to Jobs" className="mr-2" /> : undefined}
      actions={headlineTotal > 0 ? (
        <span className="text-xs text-muted-foreground">
          {headlineTotal} job{headlineTotal !== 1 ? "s" : ""}
        </span>
      ) : undefined}
    >
      {visibleTabs.map((tab) => {
        const count = tabCounts[tab.key];
        return (
          <ResponsiveTab
            key={tab.key}
            active={filter === tab.key}
            muted={count === 0}
            count={count}
            onClick={() => selectFilter(tab.key)}
          >
            {tab.label}
          </ResponsiveTab>
        );
      })}
    </ResponsiveTabHeader>
  );

  // Old /jobs?view=<key> links land here; send them to the path form. Below
  // every hook, above the first early return, so hook order is unconditional.
  if (isFilterKey(legacyView)) {
    const rest = new URLSearchParams(searchParams);
    rest.delete("view");
    const query = rest.toString();
    return <Navigate replace to={`${jobsViewRoute(legacyView)}${query ? `?${query}` : ""}`} />;
  }

  // First-time empty state -- ONLY when the entire database has zero
  // jobs. Previously this also fired when the default landing tab
  // happened to be empty (e.g. Active was empty but there were old
  // Completed jobs), which short-circuited before the filter bar
  // rendered and stranded the operator with no way to switch tabs.
  // Gating on tabCounts.all keeps the friendly "No jobs yet" pitch for
  // a truly fresh install but lets the tabbed view render whenever
  // there's anything in the database.
  if (!loading && tabCounts.all === 0 && !search) {
    if (projectsEnabled && !allProjects) {
      return withSheet(
        <PageShell pageHeader={pageHeader} stickyHeader={stickyHeader} fullBleedHeader>
          <ProjectScopedEmptyState icon={Briefcase} noun="jobs" actions={addExisting.button} />
        </PageShell>
      );
    }
    return withSheet(
      <PageShell pageHeader={pageHeader} stickyHeader={stickyHeader} fullBleedHeader>
        <div className="flex items-center justify-center" style={{ minHeight: "calc(100vh - 12rem)" }}>
          <div className="text-center max-w-sm">
            <div className="mx-auto w-14 h-14 rounded-lg bg-primary/10 flex items-center justify-center mb-5">
              <Briefcase className="w-7 h-7 text-primary" />
            </div>
            <h2 className="text-lg font-semibold text-foreground mb-2">No jobs yet</h2>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Ask an agent to start a new job. Describe what you need done and it will assemble a team and get to work.
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  /* ------------------------ Two-column All view ------------------------ */
  if (filter === "all" && !search && activeNow.length > 0) {
    return withSheet(
      <PageShell pageHeader={pageHeader} stickyHeader={stickyHeader} fullBleedHeader>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* LEFT — ACTIVE NOW */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 mb-1">
              <span className="w-2 h-2 rounded-full bg-primary" />
              <h2 className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Active now</h2>
            </div>
            {activeNow.map((job) => (
              <FullJobCard key={job.id} job={job} agentMap={agentMap} onOpen={() => navigate(`/jobs/${job.id}`)} />
            ))}
          </div>
          {/* RIGHT — RECENT */}
          <div className="space-y-3">
            <h2 className="text-[11px] uppercase tracking-wider font-semibold text-muted-foreground">Recent</h2>
            {recentForRightColumn.length === 0 ? (
              <p className="text-xs text-muted-foreground">No recent jobs.</p>
            ) : (
              recentForRightColumn.map((job) => (
                <CompactJobCard key={job.id} job={job} agentMap={agentMap} onOpen={() => navigate(`/jobs/${job.id}`)} />
              ))
            )}
          </div>
        </div>
      </PageShell>
    );
  }

  /* --------------------- Single-column filtered view -------------------- */
  return withSheet(
    <PageShell pageHeader={pageHeader} stickyHeader={stickyHeader} fullBleedHeader>
      <div className="space-y-3">
        {visibleJobs.length === 0 && !loading && (() => {
          // Tab-aware friendly empty state. Search beats the tab message --
          // if the operator typed something, the "nothing matches" is about
          // their query, not the tab.
          let Icon = Sparkles;
          let title = "Nothing here yet.";
          let body = "";
          if (search) {
            Icon = Search;
            title = "Nothing matches that search.";
            body = "Try a shorter or different term.";
          } else if (filter === "active") {
            Icon = Coffee;
            title = "Nothing on the go.";
            body = "No jobs are running and nothing's waiting on you.";
          } else if (filter === "working") {
            Icon = Coffee;
            title = "No one's working right now.";
            body = "Start a new job and your team will pick it up.";
          } else if (filter === "needs_input") {
            Icon = CheckCheck;
            title = "All caught up.";
            body = "Nothing's waiting on you right now.";
          } else if (filter === "paused") {
            Icon = Coffee;
            title = "Nothing's parked.";
            body = "No active jobs are sitting idle.";
          } else if (filter === "completed") {
            Icon = PartyPopper;
            title = "No finished jobs yet.";
            body = "Once a job wraps up, it'll show up here.";
          } else if (filter === "failed") {
            Icon = CheckCheck;
            title = "No failures.";
            body = "Nothing's gone wrong -- jobs that hit a problem show up here.";
          } else if (filter === "archived") {
            Icon = Archive;
            title = "Archive's empty.";
            body = "Jobs you tuck away will land here.";
          }
          return (
            <div className="flex items-center justify-center py-16">
              <div className="text-center max-w-sm">
                <div className="mx-auto w-20 h-20 rounded-2xl bg-muted/40 flex items-center justify-center mb-4">
                  <Icon className="w-10 h-10 text-muted-foreground/60" strokeWidth={1.5} />
                </div>
                <h2 className="text-base font-semibold text-foreground mb-1">{title}</h2>
                {body && <p className="text-sm text-muted-foreground leading-relaxed">{body}</p>}
              </div>
            </div>
          );
        })()}

        {visibleJobs.map((job) => (
          <FullJobCard key={job.id} job={job} agentMap={agentMap} onOpen={() => navigate(`/jobs/${job.id}`)} />
        ))}

        {totalPages > 1 && (
          <div className="flex items-center justify-center gap-4 pt-2">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="p-1.5 rounded-xl border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs text-muted-foreground">
              {page + 1} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={page >= totalPages - 1}
              className="p-1.5 rounded-xl border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </PageShell>
  );
}
