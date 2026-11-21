/**
 * Which agents may be members of a team.
 *
 * A member must be a registered agent: registration, the composed
 * `agents.list`, is the only existence authority (`isRegisteredAgentId`, as
 * the project presence check uses). An agent on a connected instance is
 * registered here and may be a member. A customer-facing agent may not, nor
 * may a system agent (`isRequiredSystemAgentId`: `engram` for memory,
 * `passthrough` for relays, `flowdown-compiler` and `coordinator`): none of
 * them is a team member. Customer-facing is two facts,
 * because sandboxing is not a profile choice (`agents/agent-profiles/table.ts`):
 * an agent in a jail, and an agent whose profile is `public`, jailed or not.
 * A member need not be in the team's project; the reads say so instead
 * (`inProject`).
 *
 * This is checked when an agent joins a team. A member whose agent becomes
 * customer-facing later stays a member, and can still be changed: a team is
 * advisory, and nothing is swept for it.
 *
 * The decision is pure over the facts; `liveTeamAgentFacts` reads them.
 */

import { resolveAgentProfileId } from "../agents/agent-profiles/resolve.js";
import type { AgentProfileId } from "../agents/agent-profiles/table.js";
import { isRegisteredAgentId } from "../agents/agent-scope.js";
import { readAgentJailStatus, type AgentJailStatus } from "../agents/policy/local-resource-principal.js";
import { isRequiredSystemAgentId } from "../agents/policy/system-agents.js";
import { loadConfig } from "../config/config.js";
import { teamRefusal, type TeamRefusal } from "./types.js";

export type TeamAgentFacts = {
  /** Is this row key a registered agent here? */
  isRegistered: (agentId: string) => boolean;
  jailStatus: (agentId: string) => AgentJailStatus;
  /** The agent's profile, as the agent profiles module resolves it. */
  profile: (agentId: string) => AgentProfileId;
};

/** The profile of customer-facing agents, sandboxed or not. */
const CUSTOMER_FACING_PROFILE: AgentProfileId = "public";

/** Null when the agent may be a member; otherwise the refusal to answer with. */
export function teamMemberAgentRefusal(agentId: string, facts: TeamAgentFacts): TeamRefusal | null {
  if (isRequiredSystemAgentId(agentId)) {
    return teamRefusal(
      "team_agent_not_eligible",
      `${agentId} is a system agent and cannot be a team member: it is part of the platform, not a team mate. Choose another agent.`,
    );
  }
  if (!facts.isRegistered(agentId)) {
    return teamRefusal(
      "team_agent_not_registered",
      `There is no agent ${agentId} on this instance. Use the id of a registered agent (agents_list shows them).`,
    );
  }
  const jail = facts.jailStatus(agentId);
  if (jail === "jailed") {
    return teamRefusal(
      "team_agent_not_eligible",
      `${agentId} is a sandboxed agent and cannot be a team member. Choose an agent that is not sandboxed.`,
    );
  }
  if (jail === "unknown") {
    return teamRefusal(
      "team_agent_not_eligible",
      `Whether ${agentId} is sandboxed cannot be read right now, so it was not added. Try again in a moment.`,
    );
  }
  // A harness agent works through its harness, which takes part in no core
  // team (plan `harness-agents`, part 2: teams are among what it is refused).
  if (facts.profile(agentId) === "harness") {
    return teamRefusal(
      "team_agent_not_eligible",
      `${agentId} runs on a coding harness and cannot be a team member: start it with teammate start, or message it, where the work needs it. Choose another agent.`,
    );
  }
  if (facts.profile(agentId) === CUSTOMER_FACING_PROFILE) {
    return teamRefusal(
      "team_agent_not_eligible",
      `${agentId} is a customer-facing agent (its profile is public) and cannot be a team member: it serves the public, not team mates. Choose another agent.`,
    );
  }
  return null;
}

/** The facts from the live registration, read once for the whole call. */
export function liveTeamAgentFacts(): TeamAgentFacts {
  let config: ReturnType<typeof loadConfig> | undefined;
  return {
    isRegistered: (agentId) => isRegisteredAgentId((config ??= loadConfig()), agentId),
    jailStatus: (agentId) => readAgentJailStatus(agentId),
    profile: (agentId) => resolveAgentProfileId(agentId),
  };
}
