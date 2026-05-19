import { useNavigate } from "react-router-dom";
import { useMemo } from "react";
import { Workflow } from "lucide-react";
import type { FlowRun } from "@flowdown/types.js";
import type { AgentEntry } from "@/monitors/agents";
import { relativeTime } from "@/lib/relativeTime";
import { STATUS_CLASS, ACTIVE_FLOW_STATUSES } from "@/lib/flowRunStatus";
import AgentAvatarStack from "./AgentAvatarStack";

interface Props {
  run: FlowRun;
  agentMap: Map<string, AgentEntry>;
}

function locationLabel(flowPath: string, flowName: string): string {
  const m = flowPath.match(/\/workspaces\/([^/]+)\/flows\/([^/]+)\/FLOW\.md$/i);
  if (m) {
    const [, workspace, dir] = m;
    return dir.toLowerCase() === flowName.toLowerCase() ? workspace : `${workspace} / ${dir}`;
  }
  return flowName;
}

export default function FlowRunActivityCard({ run, agentMap }: Props) {
  const navigate = useNavigate();
  const ts = run.updatedAt || run.startedAt;
  const isActive = ACTIVE_FLOW_STATUSES.includes(run.status);
  const agentIds = run.agentId ? [run.agentId] : [];
  const activeAgentIds = useMemo(
    () => (isActive && run.agentId ? new Set([run.agentId]) : undefined),
    [isActive, run.agentId],
  );

  return (
    <button
      onClick={() => navigate(`/manage/flows/${run.id}`)}
      className="w-full text-left rounded-2xl border border-border bg-card p-4 hover:bg-accent transition-colors group"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <Workflow className="shrink-0 w-4 h-4 text-muted-foreground" />
        <span className="text-sm font-medium text-foreground truncate flex-1">{run.flowName}</span>
        {ts && <span className="text-xs text-muted-foreground shrink-0">{relativeTime(ts)}</span>}
      </div>
      <div className="flex gap-4 mt-1.5 ml-6">
        <div className="flex-1 min-w-0 flex flex-col justify-between">
          <p className="text-xs text-muted-foreground truncate">
            {locationLabel(run.flowPath, run.flowName)}
            {run.currentStep ? ` · step ${run.currentStep}` : ""}
          </p>
          <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
            <span className={`text-[11px] font-medium px-1.5 py-0.5 rounded border ${STATUS_CLASS[run.status]}`}>
              {run.status.replace(/_/g, " ")}
            </span>
            {run.eventCount > 0 && (
              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                {run.eventCount} event{run.eventCount !== 1 ? "s" : ""}
              </span>
            )}
            {run.errorCount > 0 && (
              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-destructive/15 text-destructive">
                {run.errorCount} error{run.errorCount !== 1 ? "s" : ""}
              </span>
            )}
          </div>
        </div>
        {agentIds.length > 0 && (
          <div className="flex items-end shrink-0">
            <AgentAvatarStack agentIds={agentIds} agentMap={agentMap} activeAgentIds={activeAgentIds} size="md" />
          </div>
        )}
      </div>
    </button>
  );
}
