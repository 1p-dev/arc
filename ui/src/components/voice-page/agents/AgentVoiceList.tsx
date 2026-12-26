import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import { MODEL_ROW_HOVER_FILL, MODEL_ROW_PRIMARY_FILL } from "@/components/model-row-surface";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import { agentVoicePath } from "../voice-page-tabs";
import { agentVoiceLine } from "./agent-voice-words";
import { AgentFace } from "./AgentFace";
import { NOT_VOICED, notVoiced } from "./not-voiced";
import { useAgentVoiceSummaries } from "./useAgentVoiceSummaries";

/** Every agent with its voice in a line, or why it doesn't speak; choosing one opens it at its own address. */
export function AgentVoiceList({ agents, selectedId }: { agents: readonly AgentEntry[]; selectedId?: string }) {
  const [search, setSearch] = useState("");
  const voicedIds = useMemo(() => agents.filter((agent) => !notVoiced(agent)).map((agent) => agent.id), [agents]);
  const summaries = useAgentVoiceSummaries(voicedIds);

  const lineOf = (agent: AgentEntry): string => {
    const reason = notVoiced(agent);
    if (reason) return NOT_VOICED[reason].line;
    const summary = summaries[agent.id];
    if (summary === null) return "Its voice could not be read";
    return summary ? agentVoiceLine(summary) : "";
  };
  const needle = search.trim().toLowerCase();
  const found = agents.filter(
    (agent) =>
      !needle || [agent.name ?? "", agent.id, lineOf(agent)].some((text) => text.toLowerCase().includes(needle)),
  );

  return (
    <div className="space-y-3">
      <ShellSearchField
        type="search"
        value={search}
        onChange={setSearch}
        placeholder="Find an agent"
        aria-label="Find an agent"
        className="w-full"
      />
      {found.length === 0 ? (
        <p role="status" className="px-3 text-sm text-muted-foreground">
          {needle ? "No agent matches." : "There are no agents yet."}
        </p>
      ) : (
        <nav aria-label="Agents" className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
          {found.map((agent) => {
            const selected = agent.id === selectedId;
            return (
              <Link
                key={agent.id}
                to={agentVoicePath(agent.id)}
                aria-current={selected ? "true" : undefined}
                data-voice-agent={agent.id}
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  selected ? MODEL_ROW_PRIMARY_FILL : MODEL_ROW_HOVER_FILL,
                )}
              >
                <AgentFace agent={agent} className="h-8 w-8" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium leading-5 text-foreground">
                    {agent.name ?? agent.id}
                  </span>
                  {/* Its height is held while its voice is read, so the list never jumps. */}
                  <span className="block min-h-[18px] truncate text-xs leading-[18px] text-muted-foreground">
                    {lineOf(agent)}
                  </span>
                </span>
                <ChevronRight aria-hidden="true" strokeWidth={1.75} className="h-4 w-4 shrink-0 text-muted-foreground" />
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}
