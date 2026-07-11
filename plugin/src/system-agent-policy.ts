export const SYSTEM_AGENT_TAG = "System";
export const PASSTHROUGH_AGENT_ID = "passthrough";

/** Built-in agents whose reserved System tag is repaired on every boot. */
export const REQUIRED_SYSTEM_AGENT_IDS = [
  PASSTHROUGH_AGENT_ID,
  "flowdown-compiler",
  "engram",
  "coordinator",
] as const;

export function isSystemAgentTag(tag: string): boolean {
  return tag.trim().toLocaleLowerCase() === SYSTEM_AGENT_TAG.toLocaleLowerCase();
}

export function isRequiredSystemAgentId(agentId: string): boolean {
  return REQUIRED_SYSTEM_AGENT_IDS.includes(agentId as (typeof REQUIRED_SYSTEM_AGENT_IDS)[number]);
}
