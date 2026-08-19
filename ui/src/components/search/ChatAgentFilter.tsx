import { useMemo } from "react";
import { Bot } from "lucide-react";

import { useProjectScopedAgents } from "@/hooks/useProjectLinks";
import { useAgentList } from "@/monitors/hooks";

interface ChatAgentFilterProps {
  /** Agent id, or "" for all agents. */
  value: string;
  onChange: (agentId: string) => void;
  /** Instance-wide roster, matching the All-projects switch beside it. */
  allProjects?: boolean;
  /** Extra classes on the root pill -- e.g. to pin it apart from the scope tabs. */
  className?: string;
}

/**
 * The agent picker on the search sub-header, in Chats mode.
 *
 * It used to offer the whole instance roster while the results were scoped to
 * one Project, so picking an agent from elsewhere returned nothing and said
 * nothing (#436). The options are the current Project's agents now -- plus
 * whichever agent the URL already names, so a filter arrived at from a deep
 * link or a Project switch stays visible and clearable rather than becoming a
 * silent scope with no control to undo it.
 */
export function ChatAgentFilter({ value, onChange, allProjects = false, className = "" }: ChatAgentFilterProps) {
  const roster = useAgentList();
  const scoped = useProjectScopedAgents(roster);
  const agents = allProjects ? roster : scoped;

  const options = useMemo(() => {
    if (!value || agents.some((agent) => agent.id === value)) return agents;
    const selected = roster.find((agent) => agent.id === value);
    return selected ? [...agents, selected] : agents;
  }, [agents, roster, value]);

  if (options.length === 0) return null;

  return (
    <div className={`ml-3 flex items-center gap-1.5 rounded-full border border-input bg-background px-1 py-0.5 shrink-0 ${className}`}>
      <Bot className="w-3 h-3 text-muted-foreground ml-1.5" />
      <select
        aria-label="Filter chats by agent"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="px-1 py-0.5 text-xs font-medium rounded-full bg-transparent text-foreground border-none outline-none cursor-pointer"
      >
        <option value="">All agents</option>
        {options.map((agent) => (
          <option key={agent.id} value={agent.id}>{agent.name || agent.id}</option>
        ))}
      </select>
    </div>
  );
}

export default ChatAgentFilter;
