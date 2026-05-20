import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Briefcase, ChevronLeft, ChevronRight } from "lucide-react";
import PageShell from "@/components/PageShell";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useJobList, type Job, type ListJobsParams } from "@/gateway/jobsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { Card } from "@/components/ui/card";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";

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
const RECENT_LIMIT = 8;

type FilterKey = "all" | "working" | "paused" | "completed" | "archived";

const filterTabs: Array<{ key: FilterKey; label: string }> = [
  { key: "all",       label: "All" },
  { key: "working",   label: "Working now" },
  { key: "paused",    label: "Paused" },
  { key: "completed", label: "Completed" },
  { key: "archived",  label: "Archived" },
];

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

function statusForFilter(key: FilterKey): Job["status"] | undefined {
  if (key === "working" || key === "paused") return "active";
  if (key === "completed") return "completed";
  if (key === "archived") return "archived";
  return undefined;
}

// A Run stays status="active" until something explicitly sets it done/failed,
// so a crashed coordinator from days ago still trips runsActive>0. Real
// "Working now" requires (a) runs actually open, (b) not flagged for
// orchestrator resume, and (c) some sign of life within ACTIVE_STALE_MS. The
// 15-minute window covers legit between-task gaps while filtering stale jobs.
const ACTIVE_STALE_MS = 15 * 60 * 1000;
function isActuallyRunning(job: Job): boolean {
  if ((job.counts?.runsActive ?? 0) === 0) return false;
  if (job.orchestrator?.needsResume === true) return false;
  const lastTouchedAt = new Date(job.updatedAt).getTime();
  if (!Number.isFinite(lastTouchedAt)) return false;
  return Date.now() - lastTouchedAt < ACTIVE_STALE_MS;
}

function statusDot(job: Job) {
  if (job.status === "active") {
    const running = isActuallyRunning(job);
    return (
      <span
        className={`shrink-0 w-2.5 h-2.5 rounded-full ${
          running
            ? "bg-success shadow-[0_0_4px_hsl(var(--success))]"
            : "bg-warning/70"
        }`}
        title={running ? "Working now" : "Paused"}
      />
    );
  }
  if (job.status === "completed")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/40" />;
  if (job.status === "archived")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/20" />;
  return null;
}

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

function FullJobCard({ job, agentMap, onOpen }: { job: Job; agentMap: Map<string, AgentEntry>; onOpen: () => void }) {
  const ts = job.updatedAt || job.createdAt;
  const desc = job.shortDescription?.trim() || job.description?.trim();
  return (
    <button onClick={onOpen} className="w-full text-left group">
      <Card className="p-4 hover:border-primary/40 hover:shadow-sm transition-all">
        {/* Row 1: title + status dot + time */}
        <div className="flex items-center gap-2.5 min-w-0">
          {statusDot(job)}
          <span className="text-sm font-semibold text-foreground truncate flex-1">{job.title}</span>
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

function CompactJobCard({ job, agentMap, onOpen }: { job: Job; agentMap: Map<string, AgentEntry>; onOpen: () => void }) {
  const ts = job.updatedAt || job.createdAt;
  const desc = job.shortDescription?.trim() || job.description?.trim();
  return (
    <button onClick={onOpen} className="w-full text-left group">
      <Card className="p-3 hover:border-primary/40 hover:shadow-sm transition-all">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-sm font-semibold text-foreground truncate flex-1">{job.title}</span>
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
  const navigate = useNavigate();
  const { query: search } = useHeaderSearch();
  const { data: agentsData } = useAgentsMonitor();
  const agentMap = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agentsData?.agents ?? []) map.set(agent.id, agent);
    return map;
  }, [agentsData]);

  const [filter, setFilter] = useState<FilterKey>("all");
  const [page, setPage] = useState(0);

  // Reset page when search query changes
  const prevSearchRef = useRef(search);
  useEffect(() => {
    if (prevSearchRef.current !== search) {
      prevSearchRef.current = search;
      setPage(0);
    }
  }, [search]);

  const hasFilters = !!(search || filter !== "all");

  // Main list query — drives the primary column.
  const listParams: ListJobsParams = useMemo(
    () => ({
      search: search || undefined,
      status: statusForFilter(filter),
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
    }),
    [search, filter, page],
  );
  const { jobs, total, loading } = useJobList(listParams);

  // Recent list (right column) — only meaningful on "All" filter.
  const recentParams: ListJobsParams = useMemo(
    () => ({ offset: 0, limit: RECENT_LIMIT }),
    [],
  );
  const recentResult = useJobList(recentParams);
  const recentJobs = useMemo(
    () => (filter === "all" ? recentResult.jobs : []),
    [filter, recentResult.jobs],
  );

  // Apply the UI-only working/paused subdivision.
  const visibleJobs = useMemo(() => {
    if (filter === "working") return jobs.filter(isActuallyRunning);
    if (filter === "paused") return jobs.filter((j) => !isActuallyRunning(j));
    return jobs;
  }, [jobs, filter]);

  // ACTIVE NOW + RECENT split for the "All" view.
  const activeNow = useMemo(
    () => (filter === "all" ? jobs.filter(isActuallyRunning) : []),
    [jobs, filter],
  );
  const recentForRightColumn = useMemo(() => {
    if (filter !== "all") return [];
    const activeIds = new Set(activeNow.map((j) => j.id));
    return recentJobs.filter((j) => !activeIds.has(j.id)).slice(0, 6);
  }, [filter, recentJobs, activeNow]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // Empty state — no jobs at all (no filter applied)
  if (!loading && jobs.length === 0 && !hasFilters) {
    return (
      <PageShell maxWidth="full">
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

  const stickyHeader = (
    <div className="pt-4 pb-4">
      <div className="flex items-center gap-1.5">
        {filterTabs.map((tab) => {
          const isActive = filter === tab.key;
          return (
            <button
              key={tab.key}
              onClick={() => { setFilter(tab.key); setPage(0); }}
              className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
                isActive
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
        {total > 0 && (
          <span className="ml-auto text-xs text-muted-foreground">
            {total} job{total !== 1 ? "s" : ""}
          </span>
        )}
      </div>
    </div>
  );

  /* ------------------------ Two-column All view ------------------------ */
  if (filter === "all" && !search && activeNow.length > 0) {
    return (
      <PageShell maxWidth="full" stickyHeader={stickyHeader}>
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
  return (
    <PageShell maxWidth="full" stickyHeader={stickyHeader}>
      <div className="space-y-3">
        {visibleJobs.length === 0 && !loading && (
          <p className="text-sm text-muted-foreground py-8 text-center">No jobs match your filters.</p>
        )}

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
