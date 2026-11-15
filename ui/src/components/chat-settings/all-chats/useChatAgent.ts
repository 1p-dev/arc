import { agentIdFromSessionKey } from "@/components/dashboard/run-rows";
import { useAgentsMonitor } from "@/monitors/hooks";

/**
 * The agent an All chats page's per-agent part is for (Permissions for <agent>, Voice for <agent>): the chat's agent,
 * from its session key; on the new chat page, which has no chat yet, the agent the next chat starts with (the one
 * the greeting names). With its roster row and the name the part's title uses.
 */
export function useChatAgent(sessionKey: string | null, givenAgentId?: string) {
  const { data: roster } = useAgentsMonitor();
  const agentId = agentIdFromSessionKey(sessionKey ?? undefined) ?? givenAgentId ?? roster?.defaultId ?? "main";
  const agent = roster?.agents.find((entry) => entry.id === agentId);
  return { roster, agentId, agent, name: agent?.name?.trim() || agentId };
}
