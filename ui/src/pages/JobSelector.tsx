import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Briefcase, ChevronLeft, ChevronRight } from "lucide-react";
import PageShell from "@/components/PageShell";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useJobList, type Job, type ListJobsParams } from "@/gateway/jobsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";

const PAGE_SIZE = 10;

const statusFilters: Array<{ label: string; value: Job["status"] | undefined }> = [
  { label: "All", value: undefined },
  { label: "Active", value: "active" },
  { label: "Completed", value: "completed" },
  { label: "Archived", value: "archived" },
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

function statusDot(status: Job["status"]) {
  if (status === "active")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-success shadow-[0_0_4px_hsl(var(--success))]" />;
  if (status === "completed")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/40" />;
  if (status === "archived")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/20" />;
  return null;
}

function AgentAvatarStack({ agentIds, agentMap }: { agentIds: string[]; agentMap: Map<string, AgentEntry> }) {
  const navigate = useNavigate();
  if (agentIds.length === 0) return null;
  return (
    <div className="flex items-end -space-x-4 shrink-0">
      {agentIds.slice(0, 5).map((id) => {
        const agent = agentMap.get(id);
        const avatarUrl = agent?.identity?.avatarUrl;
        const emoji = agent?.identity?.emoji;
        const initial = (agent?.name ?? id)[0]?.toUpperCase() ?? "?";
        return (
          <div
            key={id}
            role="button"
            tabIndex={0}
            className="w-12 h-12 rounded-xl border-2 border-card bg-muted flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-primary/40 hover:z-10 transition-all cursor-pointer"
            title={agent?.name ?? id}
            onClick={(e) => { e.stopPropagation(); navigate(`/agents/${id}`); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); navigate(`/agents/${id}`); } }}
          >
            {avatarUrl ? (
              <img src={avatarUrl} alt={id} className="w-full h-full object-cover" />
            ) : emoji ? (
              <span className="text-base leading-none">{emoji}</span>
            ) : (
              <span className="text-xs font-semibold text-muted-foreground leading-none">{initial}</span>
            )}
          </div>
        );
      })}
      {agentIds.length > 5 && (
        <div className="w-12 h-12 rounded-xl border-2 border-card bg-muted flex items-center justify-center">
          <span className="text-[10px] font-semibold text-muted-foreground">+{agentIds.length - 5}</span>
        </div>
      )}
    </div>
  );
}

export default function JobSelector() {
  const navigate = useNavigate();
  const { query: search } = useHeaderSearch();
  const { data: agentsData } = useAgentsMonitor();
  const agentMap = useMemo(() => {
    const map = new Map<string, AgentEntry>();
    for (const agent of agentsData?.agents ?? []) map.set(agent.id, agent);
    return map;
  }, [agentsData]);

  const [statusFilter, setStatusFilter] = useState<Job["status"] | undefined>(undefined);
  const [page, setPage] = useState(0);

  // Reset page when search query changes
  const prevSearchRef = useRef(search);
  useEffect(() => {
    if (prevSearchRef.current !== search) {
      prevSearchRef.current = search;
      setPage(0);
    }
  }, [search]);

  const hasFilters = !!(search || statusFilter);
  const listParams: ListJobsParams = useMemo(
    () => ({ search: search || undefined, status: statusFilter, offset: page * PAGE_SIZE, limit: PAGE_SIZE }),
    [search, statusFilter, page],
  );

  const { jobs, total, loading } = useJobList(listParams);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // Empty state -- no jobs at all
  if (!loading && jobs.length === 0 && !hasFilters) {
    return (
      <PageShell>
        <div className="flex items-center justify-center" style={{ minHeight: "calc(100vh - 12rem)" }}>
          <div className="text-center max-w-sm">
            <div className="mx-auto w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center mb-5">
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
        {statusFilters.map((sf) => (
          <button
            key={sf.label}
            onClick={() => { setStatusFilter(sf.value); setPage(0); }}
            className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
              statusFilter === sf.value
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            {sf.label}
          </button>
        ))}
        {total > 0 && (
          <span className="ml-auto text-xs text-muted-foreground">
            {total} job{total !== 1 ? "s" : ""}
          </span>
        )}
      </div>
    </div>
  );

  return (
    <PageShell stickyHeader={stickyHeader}>
      <div className="space-y-5">
      {/* No results after filtering */}
      {jobs.length === 0 && !loading && (
        <p className="text-sm text-muted-foreground py-8 text-center">No jobs match your filters.</p>
      )}

      {/* Job cards -- spacious vertical list */}
      <div className="space-y-2">
        {jobs.map((job) => {
          const ts = job.updatedAt || job.createdAt;
          const desc = job.shortDescription?.trim() || job.description?.trim();
          return (
            <button
              key={job.id}
              onClick={() => navigate(`/jobs/${job.id}`)}
              className="w-full text-left rounded-lg border border-border bg-card p-4 hover:bg-accent transition-colors group"
            >
              {/* Row 1: title + status dot + time */}
              <div className="flex items-center gap-2.5 min-w-0">
                {statusDot(job.status)}
                <span className="text-sm font-medium text-foreground truncate flex-1">{job.title}</span>
                {ts && <span className="text-xs text-muted-foreground shrink-0">{relativeTime(ts)}</span>}
              </div>
              {/* Row 2: two columns -- left: description + badges, right: avatars */}
              {(desc || (job.counts && (job.counts.tasks > 0 || job.counts.runs > 0)) || (job.agents && job.agents.length > 0)) && (
                <div className="flex gap-4 mt-1.5 ml-5">
                  <div className="flex-1 min-w-0 flex flex-col justify-between">
                    {desc && (
                      <p className="text-xs text-muted-foreground line-clamp-2">{desc}</p>
                    )}
                    {job.counts && (job.counts.tasks > 0 || job.counts.runs > 0) && (
                      <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                        {job.counts.runs > 0 && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            {job.counts.runs} run{job.counts.runs !== 1 ? "s" : ""}
                          </span>
                        )}
                        {job.counts.tasks > 0 && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            {job.counts.tasks} task{job.counts.tasks !== 1 ? "s" : ""}
                          </span>
                        )}
                        {job.counts.tasksDone > 0 && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-success/15 text-success">
                            {job.counts.tasksDone} done
                          </span>
                        )}
                        {job.counts.runsActive > 0 && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-info/15 text-info">
                            {job.counts.runsActive} active
                          </span>
                        )}
                        {job.counts.tasksFailed > 0 && (
                          <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-destructive/15 text-destructive">
                            {job.counts.tasksFailed} failed
                          </span>
                        )}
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
            </button>
          );
        })}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-4 pt-2">
          <button
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0}
            className="p-1.5 rounded-md border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-xs text-muted-foreground">
            {page + 1} / {totalPages}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            disabled={page >= totalPages - 1}
            className="p-1.5 rounded-md border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
      </div>
    </PageShell>
  );
}
