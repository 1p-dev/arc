/**
 * An agent's memberships go with the agent.
 *
 * `forgetAgentTeamMemberships` is the step agent deletion calls (the agent
 * profiles session adds it to `removeAgentRecord`, the one door for what is
 * stored about an agent; LOG.md, 2026-11-11). Until that lands, and for an
 * agent an older image or a hand edit removed, the boot sweep
 * (`sweepTeamMembershipsOfUnregisteredAgents`) removes the memberships of any
 * agent that is no longer registered, as the profile fill does for its rows
 * (`agents/agent-profiles/fill.ts`).
 *
 * Both remove the member rows and clear every `reportsTo` that named the
 * agent, announce each team that changed, and are safe to repeat and on empty
 * tables.
 */

import { listAgentIds } from "../agents/agent-scope.js";
import { loadConfig } from "../config/config.js";
import { emitTeamsChanged } from "./events.js";
import { deleteMembershipsOfAgents, listTeamMemberAgentIds } from "./store.js";
import { teamAgentKey } from "./validate.js";

/** Remove this agent from every team. Returns the teams that changed. */
export async function forgetAgentTeamMemberships(agentId: string): Promise<{ teamIds: string[] }> {
  const key = teamAgentKey(agentId);
  if (!key) {
    return { teamIds: [] };
  }
  const teamIds = await deleteMembershipsOfAgents([key], new Date().toISOString());
  emitTeamsChanged(teamIds);
  return { teamIds };
}

export type TeamMembershipSweepResult = {
  /** Agent ids whose memberships were removed, as stored. */
  removedAgentIds: string[];
  teamIds: string[];
  /** The registrations could not be read, so nothing was removed. */
  registryUnreadable: boolean;
};

/**
 * Remove the memberships of every agent that is not registered. Nothing is
 * removed when the registration cannot be read, or reads as the bootstrap
 * shape with no agents of its own: that is a configuration that has not
 * composed its agents, and answering "absent" from it would empty every team
 * (the same guard as `projects/agent-presence.ts`).
 */
export async function sweepTeamMembershipsOfUnregisteredAgents(
  deps: { registeredAgentIds: () => readonly string[] | null; now: () => string } = {
    registeredAgentIds: liveRegisteredAgentIds,
    now: () => new Date().toISOString(),
  },
): Promise<TeamMembershipSweepResult> {
  const registered = deps.registeredAgentIds();
  if (registered === null) {
    return { removedAgentIds: [], teamIds: [], registryUnreadable: true };
  }
  const known = new Set(registered);
  const gone = listTeamMemberAgentIds().filter((agentId) => !known.has(agentId));
  const teamIds = await deleteMembershipsOfAgents(gone, deps.now());
  emitTeamsChanged(teamIds);
  return { removedAgentIds: gone, teamIds, registryUnreadable: false };
}

/** The registered agent ids, or null when the registration has not composed any. */
function liveRegisteredAgentIds(): string[] | null {
  const config = loadConfig();
  const list = config.agents?.list;
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }
  // The composed registration, as `isRegisteredAgentId` reads it.
  return listAgentIds(config);
}
