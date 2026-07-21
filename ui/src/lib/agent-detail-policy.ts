export const ENGRAM_AGENT_ID = "engram";

/** Engram is coordinator-owned and cannot be selected as an ordinary chat target. */
export function canChatWithAgent(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId) && agentId !== ENGRAM_AGENT_ID;
}

export function filterChatCapableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canChatWithAgent(agent.id));
}

/** Reserved agents may expose existing transcripts without accepting new chats. */
export function canBrowseAgentSessions(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId);
}

export function filterSessionBrowsableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canBrowseAgentSessions(agent.id));
}

export function isEngramSession(
  sessionKey: string,
  agentId?: string | null,
): boolean {
  const keyAgentId = /^agent:([^:]+):/.exec(sessionKey)?.[1];
  return agentId === ENGRAM_AGENT_ID || keyAgentId === ENGRAM_AGENT_ID;
}

export type AgentDetailAccess = {
  reserved: boolean;
  editableIdentity: boolean;
  showChat: boolean;
  showTagsEditor: boolean;
  topTabs: readonly string[] | null;
  advancedTabs: readonly string[] | null;
};

const ENGRAM_ACCESS: AgentDetailAccess = {
  reserved: true,
  editableIdentity: false,
  showChat: false,
  showTagsEditor: false,
  topTabs: ["Advanced"],
  advancedTabs: ["models"],
};

const ORDINARY_ACCESS: AgentDetailAccess = {
  reserved: false,
  editableIdentity: true,
  showChat: true,
  showTagsEditor: true,
  topTabs: null,
  advancedTabs: null,
};

/** Engram exposes static identity and Model Routing as its sole control. */
export function agentDetailAccess(agentId: string | undefined): AgentDetailAccess {
  return agentId === ENGRAM_AGENT_ID ? ENGRAM_ACCESS : ORDINARY_ACCESS;
}
