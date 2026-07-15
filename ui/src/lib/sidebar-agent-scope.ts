export function resolveSidebarAgentId(
  agents: readonly { id: string }[],
  selectedAgentId: string | null | undefined,
  ready: boolean,
): string | null {
  if (!ready || !selectedAgentId) return null;
  return agents.some((agent) => agent.id === selectedAgentId) ? selectedAgentId : null;
}
