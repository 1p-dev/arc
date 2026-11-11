/**
 * An agent's memberships go with the agent.
 *
 * `forgetAgentTeamMemberships` is the step agent deletion is to call: the
 * agent profiles session adds it to `removeAgentRecord`, the one door for what
 * is stored about an agent (LOG.md, 2026-11-11). Until that step exists, the
 * boot sweep (`sweepTeamMembershipsOfUnregisteredAgents`) is what removes a
 * deleted agent's memberships, at the next boot; it also catches an agent an
 * older image or a hand edit removed.
 *
 * The sweep fails closed. Team rows are written by the operator, not worked
 * out again at every boot as the guessed profile rows are
 * (`agents/agent-profiles/fill.ts`), so a membership goes only when its agent
 * is positively gone: not registered, AND deleted (its tombstone,
 * `<agentsDir>/<id>/.deleted`) or its directory removed. An agent missing from
 * the registration for any other reason keeps its memberships: one whose
 * `agent.json` does not parse or validate for a while (the composed
 * registration skips such a file, `config/agent-files.ts`), and one created
 * and added to a team between the sweep's two reads.
 *
 * Both remove the member rows and clear every `reportsTo` that named the
 * agent, announce each team that changed, and are safe to repeat and on empty
 * tables.
 */

import { lstatSync } from "node:fs";
import path from "node:path";
import { listAgentIds } from "../agents/agent-scope.js";
import { hasAgentDeletionTombstone, resolveAgentsDir } from "../config/agent-files.js";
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

export type TeamMembershipSweepDeps = {
  /** The registered agent ids, or null when the registration has not composed any. */
  registeredAgentIds: () => readonly string[] | null;
  /** True only when the agent is positively gone; false whenever that cannot be told. */
  agentRemoved: (agentId: string) => boolean;
  now: () => string;
};

const LIVE_SWEEP: TeamMembershipSweepDeps = {
  registeredAgentIds: liveRegisteredAgentIds,
  agentRemoved: (agentId) => agentRegistrationRemoved(agentId),
  now: () => new Date().toISOString(),
};

/**
 * Remove the memberships of every agent that is not registered and is
 * positively gone (above). Nothing is removed when the registration cannot be
 * read, or reads as the bootstrap shape with no agents of its own: that is a
 * configuration that has not composed its agents (the same guard as
 * `projects/agent-presence.ts`).
 */
export async function sweepTeamMembershipsOfUnregisteredAgents(
  deps: TeamMembershipSweepDeps = LIVE_SWEEP,
): Promise<TeamMembershipSweepResult> {
  const registered = deps.registeredAgentIds();
  if (registered === null) {
    return { removedAgentIds: [], teamIds: [], registryUnreadable: true };
  }
  const known = new Set(registered);
  const gone = listTeamMemberAgentIds().filter((agentId) => !known.has(agentId) && deps.agentRemoved(agentId));
  const teamIds = await deleteMembershipsOfAgents(gone, deps.now());
  emitTeamsChanged(teamIds);
  return { removedAgentIds: gone, teamIds, registryUnreadable: false };
}

/**
 * Whether an agent is positively gone: deleted, which leaves its tombstone in
 * its directory, or its directory under the agents dir removed. False when the
 * directory is there or cannot be looked at, so the sweep keeps what it cannot
 * be sure of. A row key that is not an agent id at all (only a crafted restore
 * writes one) names no agent that could come back, and is gone.
 */
export function agentRegistrationRemoved(agentId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (teamAgentKey(agentId) !== agentId) {
    return true;
  }
  if (hasAgentDeletionTombstone(agentId, env)) {
    return true;
  }
  try {
    lstatSync(path.join(resolveAgentsDir(env), agentId));
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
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
