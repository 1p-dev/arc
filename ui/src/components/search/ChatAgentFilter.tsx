import { useMemo } from "react";

import { AgentPicker } from "@/components/AgentPicker";
import { useProjectScopedAgents } from "@/hooks/useProjectLinks";
import { cn } from "@/lib/utils";
import { useAgentList } from "@/monitors/hooks";

/** Picker value standing in for "no agent filter". The URL uses "" for this. */
const ALL_AGENTS_SCOPE = "__all_agents__";

interface ChatAgentFilterProps {
  /** Agent id, or "" for all agents. */
  value: string;
  onChange: (agentId: string) => void;
  /** Instance-wide roster, matching the All-projects switch beside it. */
  allProjects?: boolean;
  /** Extra classes on the trigger -- e.g. to pin it apart from the scope tabs. */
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
 *
 * The affordance itself is the house AgentPicker (avatars, search box, an
 * "All agents" row), the same control the raw-sessions browser scopes by, so
 * an agent is chosen the same way here as everywhere else rather than through
 * a bare native select.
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
    <AgentPicker
      agents={options}
      value={value || ALL_AGENTS_SCOPE}
      onChange={(next) => onChange(next === ALL_AGENTS_SCOPE ? "" : next)}
      placeholder="All agents"
      // w-auto so the trigger sizes to its label: the default is w-full, which
      // in the sub-header would stretch it across the strip.
      triggerClassName={cn("h-8 w-auto max-w-[12rem] sm:h-8", className)}
      specialOption={{
        value: ALL_AGENTS_SCOPE,
        label: "All agents",
        hint: "Chats from every agent",
      }}
    />
  );
}

export default ChatAgentFilter;
