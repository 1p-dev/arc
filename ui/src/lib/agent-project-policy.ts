export const SYSTEM_AGENT_TAG = "System";
export const PASSTHROUGH_AGENT_ID = "passthrough";

export function isSystemAgentTag(tag: string): boolean {
  return tag.trim().toLocaleLowerCase() === SYSTEM_AGENT_TAG.toLocaleLowerCase();
}

/**
 * A system agent: the passthrough agent by its id, and every other built-in
 * one (the coordinator, the Flowdown compiler, Engram) by the reserved System
 * tag the runtime keeps on them. Both facts come from the runtime's
 * `agents/policy/system-agents.ts`; this is the UI's copy of how to read them.
 */
export function isSystemAgent(agentId: string | undefined, tags: readonly string[]): boolean {
  return agentId === PASSTHROUGH_AGENT_ID || tags.some((tag) => isSystemAgentTag(tag));
}

export function canManageAgentProjects(agentId: string | undefined, tags: string[]): boolean {
  return Boolean(agentId) && !isSystemAgent(agentId, tags);
}
