/**
 * Reading teams for the wire: `teams.list` and `teams.get`, and the tools of
 * the next round.
 *
 * With a project named, only teams linked to that project are answered, and
 * each member says whether its agent is in that project (`inProject`): a
 * member need not be, and the page and the tools warn and advise adding it.
 * A team that is not linked to the named project is refused rather than
 * answered, so a caller scoped to one project cannot read another's team by
 * its id.
 */

import { getProject } from "../projects/store.js";
import { blankProjectId, projectAgentIds, projectNotFound, teamProjectIds } from "./project-links.js";
import { listTeamRecords, readTeamRecord, type TeamRecord } from "./store.js";
import { teamRefusal, type Team, type TeamAnswer, type TeamListAnswer } from "./types.js";

/** The wire shape of one team. `inProject` is the named project's agents, when one was named. */
export function teamView(record: TeamRecord, projectIds: readonly string[], inProject?: ReadonlySet<string>): Team {
  return {
    id: record.id,
    name: record.name,
    summary: record.summary,
    description: record.description,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    members: record.members.map((member) => ({
      agentId: member.agentId,
      role: member.role,
      title: member.title,
      summary: member.summary,
      description: member.description,
      position: member.position,
      ...(inProject ? { inProject: inProject.has(member.agentId) } : {}),
    })),
    projectIds: [...projectIds],
  };
}

/** Who is reading a team: the agent as member rows key it, whether it is the main agent, and its chat's project. */
export type TeamReader = { agentKey: string | null; isMain: boolean; projectId: string };

/**
 * May this reader see the team by its id: it is in the reader's project, the
 * reader is one of its members, or the reader is the main agent, who changes
 * any team and so must be able to read any. `team_list` answers by this rule,
 * and a team tab beside the chat opens by it.
 */
export function mayReadTeam(team: Pick<Team, "projectIds" | "members">, reader: TeamReader): boolean {
  return (
    reader.isMain ||
    team.projectIds.includes(reader.projectId) ||
    team.members.some((member) => member.agentId === reader.agentKey)
  );
}

/** No team has this id. A blank id gets a sentence of its own, never one with a gap where the id goes. */
export function teamNotFound(teamId: string): ReturnType<typeof teamRefusal> {
  const id = teamId.trim();
  return teamRefusal(
    "team_not_found",
    id
      ? `There is no team ${id}. List the teams to find its id.`
      : "A team id cannot be blank. List the teams to find its id.",
  );
}

/** The project a read is scoped to: none when none is named; a blank or unknown id is refused, never read as none. */
function scopedProject(projectId: string | undefined) {
  if (projectId === undefined) {
    return { ok: true as const, projectId: undefined };
  }
  const id = projectId.trim();
  if (!id) {
    return blankProjectId();
  }
  return getProject(id) ? { ok: true as const, projectId: id } : projectNotFound(id);
}

export function listTeams(params: { projectId?: string }): TeamListAnswer {
  const scope = scopedProject(params.projectId);
  if (!scope.ok) {
    return scope;
  }
  const projectsOf = teamProjectIds();
  const records = listTeamRecords();
  if (scope.projectId === undefined) {
    return { ok: true, teams: records.map((record) => teamView(record, projectsOf[record.id] ?? [])) };
  }
  const projectId = scope.projectId;
  const agents = projectAgentIds(projectId);
  return {
    ok: true,
    teams: records
      .filter((record) => (projectsOf[record.id] ?? []).includes(projectId))
      .map((record) => teamView(record, projectsOf[record.id] ?? [], agents)),
  };
}

export function getTeam(params: { id: string; projectId?: string }): TeamAnswer {
  const scope = scopedProject(params.projectId);
  if (!scope.ok) {
    return scope;
  }
  const record = readTeamRecord(params.id.trim());
  if (!record) {
    return teamNotFound(params.id.trim());
  }
  return answerTeam(record, scope.projectId);
}

/** One team on the wire, scoped to a project when one is named. */
export function answerTeam(record: TeamRecord, projectId?: string): TeamAnswer {
  const projectIds = teamProjectIds()[record.id] ?? [];
  if (projectId === undefined) {
    return { ok: true, team: teamView(record, projectIds) };
  }
  if (!projectIds.includes(projectId)) {
    return teamRefusal(
      "team_not_in_project",
      `Team ${record.name} is not in project ${projectId}. Add it to the project with project.link, or ask without a project.`,
    );
  }
  return { ok: true, team: teamView(record, projectIds, projectAgentIds(projectId)) };
}
