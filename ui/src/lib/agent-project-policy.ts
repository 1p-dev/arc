export const SYSTEM_AGENT_TAG = "System";
export const PASSTHROUGH_AGENT_ID = "passthrough";
export const ENGRAM_AGENT_ID = "engram";

/**
 * The built-in agents the platform relies on, which are never made the main
 * agent or deleted. The UI's copy of `REQUIRED_SYSTEM_AGENT_IDS` in
 * `runtime/src/agents/policy/system-agents.ts`, pinned by
 * `system-agents.ui-parity.test.ts` beside it. Not read from the System tag:
 * the tag is also found on agents that are not on this list, and the gateway
 * refuses only the ids.
 */
export const REQUIRED_SYSTEM_AGENT_IDS = [
  PASSTHROUGH_AGENT_ID,
  "flowdown-compiler",
  ENGRAM_AGENT_ID,
  "coordinator",
] as const;

export function isSystemAgentTag(tag: string): boolean {
  return tag.trim().toLocaleLowerCase() === SYSTEM_AGENT_TAG.toLocaleLowerCase();
}

/** The runtime's `isRequiredSystemAgentId`: an exact id, the way the gateway reads it. */
export function isRequiredSystemAgentId(agentId: string | undefined): boolean {
  return REQUIRED_SYSTEM_AGENT_IDS.some((id) => id === agentId);
}

export function canManageAgentProjects(agentId: string | undefined, tags: string[]): boolean {
  return Boolean(agentId) &&
    agentId !== PASSTHROUGH_AGENT_ID &&
    !tags.some(isSystemAgentTag);
}
