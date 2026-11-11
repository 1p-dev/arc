/**
 * Teams and projects. A team belongs to projects through `project_links`
 * (`entity_type = 'team'`), many-to-many, the way agents and contact lists do;
 * the team has no project column. Linking and unlinking go through the
 * projects store, so a team left with no link falls back to the Default
 * Project there, as every entity does, and every change emits
 * `projects.updated`.
 *
 * The presence check is what lets the store refuse a link to a team that does
 * not exist and purge the links a removed team left behind.
 */

import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { registerProjectEntityPresenceCheck } from "../projects/entity-presence.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  deleteLinksForEntity,
  ensureEntityLinked,
  getProject,
  projectMembershipSet,
  reconcileProjectEntityIds,
} from "../projects/store.js";
import { listTeamIds, teamExists } from "./store.js";
import { teamRefusal, type TeamRefusal } from "./types.js";

/** Teach the projects store which teams exist. Before anything can write a membership. */
export function registerTeamProjectEntityPresenceCheck(): void {
  registerProjectEntityPresenceCheck("team", (teamId) => teamExists(teamId));
}

/** The projects a new team is linked to: the ones named, each of which must exist, else the Default Project. */
export function teamCreationProjectIds(
  requested: readonly string[] | undefined,
): { ok: true; projectIds: string[] } | TeamRefusal {
  const projectIds = [...new Set((requested ?? []).map((id) => id.trim()).filter(Boolean))];
  if (projectIds.length === 0) {
    return { ok: true, projectIds: [DEFAULT_PROJECT_ID] };
  }
  for (const projectId of projectIds) {
    if (!getProject(projectId)) {
      return projectNotFound(projectId);
    }
  }
  return { ok: true, projectIds };
}

export function projectNotFound(projectId: string): TeamRefusal {
  return teamRefusal("project_not_found", `There is no project ${projectId}. Use the id of an existing project.`);
}

/**
 * Link a team that was just written to its projects. A project removed since
 * it was checked leaves the team in the Default Project instead, so the team
 * is never left in none.
 */
export function linkNewTeam(teamId: string, projectIds: readonly string[]): void {
  try {
    ensureEntityLinked("team", teamId, [...projectIds]);
  } catch (error) {
    createSubsystemLogger("teams").warn(
      `team ${teamId} could not be linked to its projects, so it is in the Default Project: ${formatErrorMessage(error)}`,
    );
    ensureEntityLinked("team", teamId, [DEFAULT_PROJECT_ID]);
  }
}

/** A removed team's links go with it. */
export function unlinkRemovedTeam(teamId: string): void {
  deleteLinksForEntity("team", teamId);
}

/** Every team's projects, the Default Project first. */
export function teamProjectIds(): Record<string, string[]> {
  return bulkMembership("team");
}

/** The agents linked to a project, the derived system members included. */
export function projectAgentIds(projectId: string): Set<string> {
  return projectMembershipSet(projectId, "agent");
}

/** Link every team with no project to the Default Project. Returns how many links were added. */
export function reconcileTeamProjectLinks(): number {
  return reconcileProjectEntityIds("team", listTeamIds());
}
