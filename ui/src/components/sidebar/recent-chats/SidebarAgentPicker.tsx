import { Bot } from "lucide-react";
import { SIDEBAR_PANEL_ROW_HOVER, SIDEBAR_PANEL_TONE } from "@/components/sidebar/panel-tone";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import type { AgentEntry } from "@/monitors/agents";

const ROW = `w-full flex items-center gap-2.5 px-[9px] py-1 rounded-[9px] ${SIDEBAR_PANEL_ROW_HOVER} transition-colors min-h-[30px] [@media(pointer:coarse)]:min-h-[44px]`;

/**
 * The agent switcher's list, opened in the chat list's place under the agent
 * scope row, on the project picker's recessed panel (operator, 2026-10-27:
 * "make all agents panel darker (same as projects)"). The current selection
 * is left out, since the row above already shows it; All agents leads when an
 * agent is chosen.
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
  return (
    <div data-sidebar-agent-picker className={`rounded-[12px] p-1 ${SIDEBAR_PANEL_TONE}`}>
      {currentAgentId && (
        <button type="button" onClick={() => onPick(null)} className={ROW}>
          <span className="w-5 h-5 rounded-full flex items-center justify-center shrink-0">
            <Bot className="w-4 h-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          </span>
          <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">All agents</span>
        </button>
      )}
      {agents.filter((agent) => agent.id !== currentAgentId).map((agent) => {
        const name = agent.name || agent.id;
        return (
          <button key={agent.id} type="button" onClick={() => onPick(agent.id)} className={ROW} title={name}>
            <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" draggable={false} />
            <span className="flex-1 text-left text-sm truncate text-sidebar-foreground">{name}</span>
          </button>
        );
      })}
    </div>
  );
}
