import { useMemo } from "react";
import { useAgentList } from "@/monitors/hooks";
import type { TeamChatDisplayMode } from "@/lib/team-chat-display";
import type { TeamTally } from "@/lib/thread-layout";

/** The names of the agents in a turn's messages, the chat's own first, as the roster names them. */
export function useRunNames(tally: TeamTally): string[] {
  const agents = useAgentList();
  return useMemo(() => {
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const own = tally.agentIds.map((id) => {
      const agent = byId.get(id);
      return agent?.name ?? id;
    });
    return [...own, ...tally.names];
  }, [agents, tally.agentIds, tally.names]);
}

export function messagesLabel(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"}`;
}

export function namesLabel(names: string[]): string {
  if (names.length === 0) return "Team messages";
  if (names.length === 1) return names[0];
  return `${names[0]} ↔ ${names.slice(1).join(", ")}`;
}

/** What the control for a turn's messages says it does: the line, the marker and the chip all read the same. */
export function runControlLabel(mode: TeamChatDisplayMode, open: boolean, names: string, count: string): string {
  return mode === "hide"
    ? `${open ? "Hide" : "Show"} ${count} between agents: ${names}`
    : `${open ? "Fold" : "Show"} team messages: ${names}, ${count}`;
}
