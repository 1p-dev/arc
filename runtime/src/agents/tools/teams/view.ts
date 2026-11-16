/**
 * A team as `team_list` and `team_admin` answer it: compact, for a model.
 *
 * Only what an agent can act on: ids the other tools take (the team's, each
 * member's agent, each project's), the text people wrote, and nothing empty.
 * Timestamps and positions are left out; the members come in chart order.
 *
 * A member need not be in the team's project (private-repo
 * 1p/plans/teams/PLAN.md, "Teams and projects"). Each member says whether it
 * is, and one that is not carries a warning naming the tool that adds it,
 * `project_membership` with entity type agent. Which project is meant: the
 * chat's, when the team is in it, since that is where the agent is working;
 * otherwise every project the team is in.
 */

import { getProject } from "../../../projects/store.js";
import { projectAgentIds } from "../../../teams/project-links.js";
import type { Team, TeamMember } from "../../../teams/types.js";
import type { TeamCaller } from "./caller.js";

export type ProjectRef = { id: string; name: string };

export type TeamMemberView = {
  agentId: string;
  role: string;
  title?: string;
  summary?: string;
  description?: string;
  reportsTo?: string;
  inProject: boolean;
  warning?: string;
};

export type TeamView = {
  id: string;
  name: string;
  summary?: string;
  description?: string;
  projects: ProjectRef[];
  members: TeamMemberView[];
};

/** Presents teams, and the projects they name, for one call. */
export type TeamViewer = {
  project: (projectId: string) => ProjectRef;
  team: (team: Team) => TeamView;
};

/** One viewer per call, so each project's name and agents are read once however many teams it shows. */
export function createTeamViewer(caller: Pick<TeamCaller, "projectId" | "isMain">): TeamViewer {
  const projects = new Map<string, ProjectRef>();
  const agents = new Map<string, Set<string>>();
  const project = (projectId: string): ProjectRef => {
    let ref = projects.get(projectId);
    if (!ref) {
      ref = { id: projectId, name: getProject(projectId)?.name ?? projectId };
      projects.set(projectId, ref);
    }
    return ref;
  };
  const agentsOf = (projectId: string): Set<string> => {
    let set = agents.get(projectId);
    if (!set) {
      set = projectAgentIds(projectId);
      agents.set(projectId, set);
    }
    return set;
  };
  return {
    project,
    team: (team) => {
      const where = team.projectIds.includes(caller.projectId) ? [caller.projectId] : team.projectIds;
      return {
        id: team.id,
        name: team.name,
        ...(team.summary ? { summary: team.summary } : {}),
        ...(team.description ? { description: team.description } : {}),
        projects: team.projectIds.map(project),
        members: team.members.map((member) => {
          const missing = where.filter((projectId) => !agentsOf(projectId).has(member.agentId)).map(project);
          return memberView(member, missing, caller.isMain);
        }),
      };
    },
  };
}

function memberView(member: TeamMember, missing: readonly ProjectRef[], callerIsMain: boolean): TeamMemberView {
  return {
    agentId: member.agentId,
    role: member.role,
    ...(member.title ? { title: member.title } : {}),
    ...(member.summary ? { summary: member.summary } : {}),
    ...(member.description ? { description: member.description } : {}),
    ...(member.reportsTo ? { reportsTo: member.reportsTo } : {}),
    inProject: missing.length === 0,
    ...(missing.length > 0 ? { warning: notInProjectWarning(member.agentId, missing, callerIsMain) } : {}),
  };
}

/** The advice for a member whose agent is not in the project: add it, with the tool that does. */
export function notInProjectWarning(agentId: string, missing: readonly ProjectRef[], callerIsMain: boolean): string {
  const where = missing.map((ref) => `${ref.name} (${ref.id})`).join(", ");
  const [only] = missing;
  const call =
    missing.length === 1 && only
      ? `project_membership (action add, entity_type agent, entity_id ${agentId}, project ${only.id})`
      : `project_membership (action add, entity_type agent, entity_id ${agentId}), once for each project`;
  const who = callerIsMain ? "Add it with" : "Ask the main agent to add it with";
  return `${agentId} is not in project${missing.length === 1 ? "" : "s"} ${where}, where this team is. ${who} ${call}.`;
}
