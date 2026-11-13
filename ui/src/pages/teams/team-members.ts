import type { Team, TeamMember } from "@/gateway/teamsApi";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import type { AgentEntry } from "@/monitors/agents";
import { TEAM_LIMITS } from "./team-limits";

/** The roles the role control offers by name. Any other text is allowed too, under Other. */
export const COMMON_ROLES = ["manager", "worker", "specialist"] as const;

/** A role as a person reads it: the common ones capitalised, anything else as written. */
export function roleLabel(role: string): string {
  const trimmed = role.trim();
  if (!trimmed) return "Member";
  return (COMMON_ROLES as readonly string[]).includes(trimmed.toLowerCase())
    ? trimmed[0].toUpperCase() + trimmed.slice(1).toLowerCase()
    : trimmed;
}

/** The role control's four choices: the three common roles, and Other for any other word. */
export type RoleChoice = (typeof COMMON_ROLES)[number] | "other";

/**
 * A stored role as the role control reads it: one of the three, in any case
 * and with any space round it, chooses that word; anything else is Other with
 * its text. An empty role is the runtime's default, a worker.
 */
export function readRole(stored: string): { choice: RoleChoice; other: string } {
  const trimmed = stored.trim();
  if (!trimmed) return { choice: "worker", other: "" };
  const common = COMMON_ROLES.find((role) => role === trimmed.toLowerCase());
  return common ? { choice: common, other: "" } : { choice: "other", other: trimmed };
}

/** Whether a stored role is a manager's, in any case and with any space round it, as the runtime reads it. */
export function isManagerRole(role: string): boolean {
  return readRole(role).choice === "manager";
}

/** What the role control stores: the common role, or the other text as typed, trimmed as the runtime trims it. */
export function roleValue(choice: RoleChoice, other: string): string {
  return choice === "other" ? other.trim() : choice;
}

const NAME_LIST = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** Names as a sentence lists them: "Helper", "Helper and Legal", "Ada, Ben and Cy". */
export function listNames(names: readonly string[]): string {
  return NAME_LIST.format(names);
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
 * The agents the page draws members with. Until `agents.list` has answered
 * once (`ready`), a member is neither present nor missing; `failed` says the
 * list could not be read at all.
 */
export type TeamRoster = {
  ready: boolean;
  failed: boolean;
  agents: readonly AgentEntry[];
  byId: ReadonlyMap<string, AgentEntry>;
};

/** The roster from the agents monitor's snapshot. */
export function teamRoster(snapshot: { data: { agents: AgentEntry[] } | null; error: string | null }): TeamRoster {
  const agents = snapshot.data?.agents ?? [];
  return {
    ready: snapshot.data !== null,
    failed: snapshot.data === null && snapshot.error !== null,
    agents,
    byId: new Map(agents.map((agent) => [agent.id, agent])),
  };
}

/**
 * What the page knows about the agent behind a member: the agent itself, that
 * it no longer exists, or nothing yet because the agents have not loaded. A
 * missing agent is drawn as missing, never hidden; an unknown one neutrally.
 */
export type MemberAgent =
  | { kind: "agent"; agent: AgentEntry; name: string }
  | { kind: "missing"; name: string }
  | { kind: "unknown"; name: string };

export function resolveMemberAgent(member: TeamMember, roster: TeamRoster): MemberAgent {
  if (!roster.ready) return { kind: "unknown", name: member.agentId };
  const agent = roster.byId.get(member.agentId);
  if (!agent) return { kind: "missing", name: member.agentId };
  return { kind: "agent", agent, name: agent.name || agent.id };
}

/**
 * Whether to warn that a member's agent is outside the project on screen. Only
 * a read that named a project answers it; without one (All projects, or a team
 * read without its project) there is nothing to warn about. Only an agent the
 * page has loaded is warned about: a missing agent carries its own state, and
 * one not loaded yet is neither, so nothing is offered to add before the agents
 * are known.
 */
export function memberOutsideProject(member: TeamMember, agent: MemberAgent): boolean {
  return agent.kind === "agent" && member.inProject === false;
}

/**
 * Why Add member is unavailable, in the words shown beside it; null when it is
 * available. `choices` is how many agents the picker could offer.
 */
export function addMemberBlocked(team: Team, roster: TeamRoster, choices: number): string | null {
  if (team.members.length >= TEAM_LIMITS.members) return `A team holds at most ${TEAM_LIMITS.members} members.`;
  if (roster.failed) return "The agents could not be loaded. Reload the page to try again.";
  if (!roster.ready) return "Loading the agents…";
  if (choices === 0) return "Every agent that can join is already in this team.";
  return null;
}

/**
 * An agent-shaped row for a member whose agent is gone, so the "reports to"
 * picker can still show and offer it.
 */
export function placeholderAgent(agentId: string): AgentEntry {
  return { id: agentId, name: agentId, isDefault: false, sessions: { count: 0 } };
}
