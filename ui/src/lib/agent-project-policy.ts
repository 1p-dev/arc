export const SYSTEM_AGENT_TAG = "System";
export const PASSTHROUGH_AGENT_ID = "passthrough";

export function isSystemAgentTag(tag: string): boolean {
  return tag.trim().toLocaleLowerCase() === SYSTEM_AGENT_TAG.toLocaleLowerCase();
}

export function canManageAgentProjects(agentId: string | undefined, tags: string[]): boolean {
  return Boolean(agentId) &&
    agentId !== PASSTHROUGH_AGENT_ID &&
    !tags.some(isSystemAgentTag);
}
