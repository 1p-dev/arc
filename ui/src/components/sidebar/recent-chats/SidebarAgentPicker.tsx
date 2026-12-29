import { useEffect, useRef } from "react";
import { Bot, Check } from "lucide-react";
import { COARSE_ROW } from "@/components/sidebar/drawer-rows";
import { SIDEBAR_PANEL_ROW_HOVER, SIDEBAR_PANEL_TONE } from "@/components/sidebar/panel-tone";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import type { AgentEntry } from "@/monitors/agents";

const ROW = `w-full flex items-center gap-2.5 px-[9px] py-1 rounded-[9px] ${SIDEBAR_PANEL_ROW_HOVER} transition-colors min-h-[30px] ${COARSE_ROW}`;

/**
 * The list of agents, opened in the chat list's place from the filter menu's Agent row, on the project picker's recessed
 * panel. All agents leads, and the current
 * choice has a tick: with All agents nothing else on screen says it. It takes the focus as it opens, on that choice.
 */
export function SidebarAgentPicker({
  agents,
  currentAgentId,
  onPick,
}: {
  /** Already ranked, most used first. */
  agents: AgentEntry[];
  currentAgentId: string | null;
  onPick: (agentId: string | null) => void;
}) {
  const currentRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    currentRef.current?.focus({ preventScroll: true });
  }, []);
  const chosen = (agentId: string | null) => (agentId === currentAgentId ? { ref: currentRef, "aria-current": true } : {});
  const tick = (agentId: string | null) => (
    agentId === currentAgentId ? <Check className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" /> : null
  );
  return (
    <div data-sidebar-agent-picker role="group" aria-label="Agents" className={`rounded-[12px] p-1 ${SIDEBAR_PANEL_TONE}`}>
      <button type="button" onClick={() => onPick(null)} className={ROW} {...chosen(null)}>
        <span className="w-5 h-5 rounded-full flex items-center justify-center shrink-0">
          <Bot className="w-4 h-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">All agents</span>
        {tick(null)}
      </button>
      {agents.map((agent) => {
        const name = agent.name || agent.id;
        return (
          <button key={agent.id} type="button" onClick={() => onPick(agent.id)} className={ROW} title={name} {...chosen(agent.id)}>
            <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" draggable={false} />
            <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">{name}</span>
            {tick(agent.id)}
          </button>
        );
      })}
    </div>
  );
}
