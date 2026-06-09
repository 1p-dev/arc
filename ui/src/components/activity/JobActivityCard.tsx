import { useNavigate } from "react-router-dom";
import { useMemo } from "react";
import type { JobSummary } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import { relativeTime } from "@/lib/relativeTime";
import AgentAvatarStack from "./AgentAvatarStack";

interface Props {
  job: JobSummary;
  agentMap: Map<string, AgentEntry>;
}

function statusDot(status: JobSummary["status"]) {
  if (status === "active")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-success shadow-[0_0_4px_hsl(var(--success))]" />;
  if (status === "completed")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/40" />;
  if (status === "cancelled")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-destructive/70" />;
  if (status === "archived")
    return <span className="shrink-0 w-2.5 h-2.5 rounded-full bg-muted-foreground/20" />;
  return null;
}

export default function JobActivityCard({ job, agentMap }: Props) {
  const navigate = useNavigate();
  const ts = job.updatedAt || job.createdAt;
  const desc = job.shortDescription?.trim();
  const isWorking = (job.counts?.runsActive ?? 0) > 0;
  const activeAgentIds = useMemo(
    () => (isWorking && job.agents ? new Set(job.agents) : undefined),
    [isWorking, job.agents],
  );

  return (
    <button
      onClick={() => navigate(`/jobs/${job.id}`)}
      className="w-full text-left rounded-lg border border-border bg-card p-4 hover:bg-accent transition-colors group"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        {statusDot(job.status)}
        <span className="text-sm font-medium text-foreground truncate flex-1">{job.title}</span>
        {ts && <span className="text-xs text-muted-foreground shrink-0">{relativeTime(ts)}</span>}
      </div>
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
              <AgentAvatarStack agentIds={job.agents} agentMap={agentMap} activeAgentIds={activeAgentIds} size="lg" />
            </div>
          )}
        </div>
      )}
    </button>
  );
}
