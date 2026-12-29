import { cn } from "@/lib/utils";
import { BoardAvatar } from "./BoardAvatar";
import type { BoardAgentChip } from "./board-model";

export function ActiveAgentsPanel({
  agents, runningCount, waitingCount, hideCounts = false, selectedAgentId, hoveredAgentId, onSelectAgent, onHoverAgent,
}: {
  agents: readonly BoardAgentChip[];
  runningCount: number;
  waitingCount: number;
  hideCounts?: boolean;
  selectedAgentId: string | null;
  hoveredAgentId: string | null;
  onSelectAgent: (agentId: string | null) => void;
  onHoverAgent: (agentId: string | null) => void;
}) {
  const isMany = agents.length > 12;
  const isDense = agents.length >= 14;
  return (
    <div className={cn("kb-panel-agents flex min-w-0 max-w-full flex-col gap-[5px] rounded-[13px] bg-card px-3 pb-2 pt-[7px] shadow-surface", isMany ? "flex-[1_1_560px]" : "flex-[0_1_auto]")} data-board-agents-panel="">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[11.5px] font-semibold leading-[14px] text-foreground">Active agents</h2>
        {!hideCounts ? (
          <div className="flex items-center gap-[9px] text-[11px] leading-[14px] tabular-nums text-muted-foreground">
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><span className="inline-block h-[7px] w-[7px] shrink-0 rounded-full [corner-shape:round] bg-[hsl(var(--status-running))]" aria-hidden="true" />{runningCount} working</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap"><span className="kb-dot-wait inline-block h-[7px] w-[7px] shrink-0 rounded-full [corner-shape:round]" aria-hidden="true" />{waitingCount} waiting</span>
          </div>
        ) : null}
      </div>
      <div className={cn("kb-agents-wrap flex min-h-[44px] flex-1 flex-wrap content-center items-center", isDense ? "gap-1.5" : "gap-[7px]")}>
        {agents.length === 0 ? (
          <span className="text-xs text-muted-foreground">{hideCounts ? "Loading…" : "No agents running right now"}</span>
        ) : (
          agents.map((agent) => {
            const selected = selectedAgentId === agent.agentId;
            const highlighted = selected || hoveredAgentId === agent.agentId;
            const sessions = agent.sessionCount > 1 ? ` · ${agent.sessionCount} sessions` : "";
            const label = `${agent.name} (${agent.status === "running" ? "working" : "waiting"}${sessions}) ${agent.detail}`;
            return (
              <button
                key={agent.agentId}
                type="button"
                className={cn("kb-agent-btn relative inline-flex shrink-0 items-center justify-center rounded-[30%] bg-[var(--kb-chip-bg)] transition-[transform,box-shadow,opacity] duration-150", isDense ? "h-7 w-7" : "h-8 w-8", agent.status === "waiting" && "is-waiting opacity-75", highlighted && "is-selected")}
                aria-label={label}
                aria-pressed={selected}
                title={label}
                onClick={() => onSelectAgent(selected ? null : agent.agentId)}
                onMouseEnter={() => onHoverAgent(agent.agentId)}
                onMouseLeave={() => onHoverAgent(null)}
                onFocus={() => onHoverAgent(agent.agentId)}
                onBlur={() => onHoverAgent(null)}
              >
                <BoardAvatar url={agent.avatarUrl} fallbackUrl={agent.avatarFallbackUrl} name={agent.name} size="md" />
                <span className={cn("absolute -bottom-0.5 -right-0.5 rounded-full [corner-shape:round] border-card", isDense ? "h-[8.5px] w-[8.5px] border-[1.5px]" : "h-[9.5px] w-[9.5px] border-2", agent.status === "waiting" ? "kb-dot-wait" : "bg-[hsl(var(--status-running))]")} aria-hidden="true" />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
