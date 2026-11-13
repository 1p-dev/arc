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

/**
 * The projects a new team is to be linked to: the ones named, each of which
 * must exist, else the Default Project. A blank id is refused, never read as
 * none named. Each one is checked again where the team is written
 * (`linkNewTeam`).
 */
export function teamCreationProjectIds(
  requested: readonly string[] | undefined,
): { ok: true; projectIds: string[] } | TeamRefusal {
  const named = (requested ?? []).map((id) => id.trim());
  if (named.includes("")) {
    return blankProjectId();
  }
  const projectIds = [...new Set(named)];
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

/** A project id that is only blanks: refused as naming no project there is, never read as "no project". */
export function blankProjectId(): TeamRefusal {
  return teamRefusal(
    "project_not_found",
    "A project id cannot be blank. Use the id of an existing project, or leave the project out.",
  );
}

/**
 * Link a team being written to its projects. It runs inside the transaction
 * that writes the team and its members (`insertTeamRecord`), so the three are
 * written together or not at all, and the boot's reconcile never meets the
 * team with no link and files it in the Default Project as well. Each project
 * is checked again here, inside the write lock: one removed since the request
 * was checked refuses the whole write, and nothing is filed anywhere else.
 * The links themselves are the projects store's to write.
 */
export function linkNewTeam(teamId: string, projectIds: readonly string[]): TeamRefusal | null {
  for (const projectId of projectIds) {
    if (!getProject(projectId)) {
      return projectNotFound(projectId);
    }
  }
  ensureEntityLinked("team", teamId, [...projectIds]);
  return null;
}

/**
 * The projects a copy of this team is linked to: the source's that are there
 * (a link a removed project left behind is the boot purge's to clear), else
 * the Default Project.
 */
export function teamCopyProjectIds(sourceId: string): string[] {
  const linked = (teamProjectIds()[sourceId] ?? []).filter((projectId) => getProject(projectId) !== null);
  return linked.length > 0 ? linked : [DEFAULT_PROJECT_ID];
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
