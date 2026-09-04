import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";

export const ENGRAM_AGENT_ID = "engram";

/** Engram is coordinator-owned and cannot be selected as an ordinary chat target. */
export function canChatWithAgent(agentId: string | null | undefined): agentId is string {
  return Boolean(agentId) && agentId !== ENGRAM_AGENT_ID;
}

export function filterChatCapableAgents<T extends { id: string }>(agents: readonly T[]): T[] {
  return agents.filter((agent) => canChatWithAgent(agent.id));
}

/**
 * Whether an agent can act on anything the composer's media controls produce.
 *
 * Attachments, voice messages, speak-back and voice calls all end in a tool
 * call -- reading a file, transcribing audio, speaking a reply, holding a live
 * session. Two kinds of agent have no tools to answer with: passthrough, which
 * is a bare relay to the model, and a sandboxed agent, which is locked to the
 * tools its `sandbox` block allows and never these. Offering the controls there
 * produces a message the agent cannot act on, so they are not rendered.
 */
export function agentSupportsComposerMedia(
  agent: { id: string; sandbox?: boolean } | null | undefined,
): boolean {
  if (!agent) return true;
  return agent.id !== PASSTHROUGH_AGENT_ID && !agent.sandbox;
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

/**
 * ACP coding-harness child sessions (`agent:<id>:acp:<uuid>`). The harness is
 * an external process: it cannot receive webchat messages, so its transcript
 * is browse-only. Interact with it from the parent chat that spawned it. Same
 * structural-key classifier the monitors use.
 */
export function isAcpHarnessSession(sessionKey: string | null | undefined): boolean {
  return Boolean(sessionKey?.includes(":acp:"));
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
