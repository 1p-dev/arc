import type { TeamMember } from "@/gateway/teamsApi";
import { ENGRAM_AGENT_ID } from "@/lib/agent-detail-policy";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import type { AgentEntry } from "@/monitors/agents";

/** The roles the role field offers. Any other text is allowed too. */
export const COMMON_ROLES = ["manager", "worker", "specialist"] as const;

/** A role as a person reads it: the common ones capitalised, anything else as written. */
export function roleLabel(role: string): string {
  const trimmed = role.trim();
  if (!trimmed) return "Member";
  return (COMMON_ROLES as readonly string[]).includes(trimmed.toLowerCase())
    ? trimmed[0].toUpperCase() + trimmed.slice(1).toLowerCase()
    : trimmed;
}

/**
 * Whether the picker offers an agent as a new member. The runtime refuses the
 * same agents (the build contract: sandboxed agents and the memory and relay
 * system agents are never members); this only keeps the picker from offering
 * a choice that would be refused.
 */
export function canBeTeamMember(agent: AgentEntry): boolean {
  return !agent.sandbox && agent.id !== ENGRAM_AGENT_ID && agent.id !== PASSTHROUGH_AGENT_ID;
}

/**
 * What the page knows about the agent behind a member: the agent itself, or
 * that it no longer exists. A missing agent is drawn as missing, never hidden.
 */
export type MemberAgent =
  | { kind: "agent"; agent: AgentEntry; name: string }
  | { kind: "missing"; name: string };

export function resolveMemberAgent(member: TeamMember, agentsById: ReadonlyMap<string, AgentEntry>): MemberAgent {
  const agent = agentsById.get(member.agentId);
  if (!agent) return { kind: "missing", name: member.agentId };
  return { kind: "agent", agent, name: agent.name || agent.id };
}

/**
 * Whether to warn that a member's agent is outside the project on screen. Only
 * a read that named a project answers it; without one (All projects) there is
 * nothing to warn about, and a missing agent carries its own state instead.
 */
export function memberOutsideProject(member: TeamMember, agent: MemberAgent): boolean {
  return agent.kind === "agent" && member.inProject === false;
}

/** The agents list as a lookup, built once per render of a page. */
export function agentsIndex(agents: readonly AgentEntry[]): Map<string, AgentEntry> {
  return new Map(agents.map((agent) => [agent.id, agent]));
}

/**
 * An agent-shaped row for a member whose agent is gone, so the "reports to"
 * picker can still show and offer it.
 */
export function placeholderAgent(agentId: string): AgentEntry {
  return { id: agentId, name: agentId, isDefault: false, sessions: { count: 0 } };
}
