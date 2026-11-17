/**
 * Who placement considers (private-repo/1p/plans/teams/PLAN.md, "Placing
 * work"): a named team's members; this chat's team; every team the caller is
 * in; or every agent the caller can start in the project. With none named,
 * the narrowest of the last three that exists. The caller is never
 * considered, nor is an agent `choosable` turns down (a system, sandboxed,
 * customer-facing, remote or test-stub agent, or one the caller may not start), nor a
 * member whose agent is not in the project, which is named instead.
 *
 * Pure: the teams and the facts about agents come in.
 */

import type { Team, TeamMember } from "../types.js";
import type { PlacementAmong, PlacementCandidate, PlacementScope, TeamRef } from "./types.js";

/**
 * At most this many candidates are weighed in one decision: a team holds at
 * most 50 members (`TEAM_LIMITS.members`), and a project with more agents
 * than that has its first 50 by id considered (the caller's teams, their
 * first 50 in team order); the scope says how many there were.
 */
export const PLACEMENT_MAX_CANDIDATES = 50;

export type PlacementScopeFacts = {
  teams: readonly Team[];
  callerAgentId: string;
  chatTeamId?: string;
  projectAgents: ReadonlySet<string>;
  /** Whether placement may choose this agent at all, wherever it is listed. */
  choosable: (agentId: string) => boolean;
};

export type PlacementScopeAnswer = { ok: true; scope: PlacementScope } | { ok: false; message: string };

/** A team of the project by its id, else by its name, case and surrounding space ignored. */
export function findTeam(teams: readonly Team[], ref: string): Team | undefined {
  const wanted = ref.trim();
  const name = wanted.toLowerCase();
  return teams.find((team) => team.id === wanted) ?? teams.find((team) => team.name.trim().toLowerCase() === name);
}

/** The refusal for a `team` that names no team here. */
export function teamNotFoundMessage(ref: string): string {
  return `There is no team "${ref.trim()}" in this chat's project: team takes a team's id or name from team_list. An arc's own division is arcDivision, not team. No session was created.`;
}

/** The refusal when who is to be considered cannot be read: the teams, the project or the agents. */
export function placementUnreadMessage(reason: string): string {
  return `Placement could not read who to consider (${reason}). Name the agent with agentId to start one. No session was created.`;
}

export function teamRefOf(team: Pick<Team, "id" | "name">): TeamRef {
  return { id: team.id, name: team.name };
}

function memberCandidate(team: Team, member: TeamMember): PlacementCandidate {
  return {
    agentId: member.agentId,
    team: teamRefOf(team),
    role: member.role,
    ...(member.title ? { title: member.title } : {}),
    ...(member.summary ? { summary: member.summary } : {}),
    ...(member.description ? { description: member.description } : {}),
  };
}

/** The scope placement reads, or the sentence that refuses the request. */
export function placementScope(
  request: { team?: string; among?: PlacementAmong },
  facts: PlacementScopeFacts,
): PlacementScopeAnswer {
  const caller = facts.callerAgentId;
  const callerTeams = facts.teams.filter((team) => team.members.some((member) => member.agentId === caller));
  const chatTeam = facts.chatTeamId ? facts.teams.find((team) => team.id === facts.chatTeamId) : undefined;
  let among: PlacementAmong;
  let teams: Team[];
  if (request.team !== undefined) {
    const named = findTeam(facts.teams, request.team);
    if (!named) {
      return { ok: false, message: teamNotFoundMessage(request.team) };
    }
    among = "team";
    teams = [named];
  } else {
    among = request.among ?? (chatTeam ? "team" : callerTeams.length > 0 ? "my_teams" : "any");
    if (among === "team" && !chatTeam) {
      return {
        ok: false,
        message:
          'This chat works in no team, so among "team" has no one to consider. Name a team with team, or ask for among "my_teams" or "any". No session was created.',
      };
    }
    if (among === "my_teams" && callerTeams.length === 0) {
      return {
        ok: false,
        message:
          'You are a member of no team in this project, so among "my_teams" has no one to consider. Ask for among "any", or name a team with team. No session was created.',
      };
    }
    teams = among === "team" && chatTeam ? [chatTeam] : among === "my_teams" ? callerTeams : [];
  }
  const candidates: PlacementCandidate[] = [];
  const notInProject: PlacementScope["notInProject"] = [];
  if (among === "any") {
    for (const agentId of [...facts.projectAgents].toSorted()) {
      if (agentId === caller || !facts.choosable(agentId)) {
        continue;
      }
      const teamRoles = facts.teams.flatMap((team) =>
        team.members.filter((member) => member.agentId === agentId).map((member) => `${member.role} in ${team.name}`),
      );
      candidates.push({ agentId, ...(teamRoles.length > 0 ? { teamRoles } : {}) });
    }
  } else {
    // An agent in two of the teams is one candidate, from the first team it is found in.
    const seen = new Set<string>();
    for (const team of teams) {
      for (const member of team.members) {
        if (member.agentId === caller || seen.has(member.agentId) || !facts.choosable(member.agentId)) {
          continue;
        }
        seen.add(member.agentId);
        if (!facts.projectAgents.has(member.agentId)) {
          notInProject.push({ agentId: member.agentId, team: teamRefOf(team) });
          continue;
        }
        candidates.push(memberCandidate(team, member));
      }
    }
  }
  // Wider means more agents: the caller's teams only when they hold a team
  // this scope did not, then any agent.
  const wider: PlacementAmong[] =
    among === "any"
      ? []
      : among === "my_teams" || !callerTeams.some((team) => !teams.includes(team))
        ? ["any"]
        : ["my_teams", "any"];
  return {
    ok: true,
    scope: {
      among,
      teams: teams.map(teamRefOf),
      candidates: candidates.slice(0, PLACEMENT_MAX_CANDIDATES),
      ...(candidates.length > PLACEMENT_MAX_CANDIDATES ? { uncapped: candidates.length } : {}),
      notInProject,
      wider,
    },
  };
}
