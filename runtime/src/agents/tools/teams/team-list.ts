/**
 * `team_list`: the teams in the chat's project, with their members
 * (private-repo 1p/plans/teams/PLAN.md, "Tools"). Deferred: loadable by
 * every active agent (`TOOLS_TEAMS` in `TOOLS_ANY_ACTIVE`) and through the
 * `team-set` and `team-admin-set` toolsets, never force-loaded.
 *
 * Three reads, all through the teams store (`teams/read.ts`):
 *   - no argument: the teams linked to the chat's project;
 *   - `team_id`: one team. It must be in the chat's project, unless the caller
 *     is one of its members or the main agent, who changes any team and so
 *     must be able to read any. Another project's team is otherwise refused
 *     without its name;
 *   - `mine: true`: the teams the calling agent is a member of, in every
 *     project ("which teams am I in").
 *
 * A team is advisory, so reading one gives no permission: who may change a
 * team is `team_admin`'s question (`access.ts`).
 */

import { listTeams, getTeam } from "../../../teams/read.js";
import type { Team } from "../../../teams/types.js";
import { jsonResult, ToolInputError } from "../common.js";
import { toolRefusalResult } from "../registry/tool-result.js";
import { resolveTeamCaller, type TeamCaller, type TeamToolContext } from "./caller.js";
import { sandboxedTeamRefusal, teamStoreRefusal, unknownTeamCallerFault } from "./refusals.js";
import { createTeamViewer } from "./view.js";

export const TEAM_LIST_TOOL_NAME = "team_list";

export const TEAM_LIST_TOOL_DESCRIPTION =
  "List the teams in this chat's project with their members: each member's role, title, notes, who it reports to, and whether it is in the project (if not, a warning says how to add it). A team's description is markdown on its remit, and a member's is markdown on its role in the team; you read them when choosing who does the work. team_id reads one team; mine: true lists the teams you are a member of, in every project. A team is advice for choosing who does a piece of work, and binds no one.";

const TEAM_LIST_PARAMETERS = {
  type: "object",
  properties: {
    team_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "One team, by its id. It must be in this chat's project, unless you are one of its members or the main agent.",
    },
    mine: {
      type: "boolean",
      description: "true: the teams you are a member of, in every project, instead of this project's teams.",
    },
  },
  additionalProperties: false,
} as const;

type TeamListParams = { teamId?: string; mine: boolean };

function readParams(raw: Record<string, unknown>): TeamListParams {
  const teamId = raw.team_id;
  if (teamId !== undefined && (typeof teamId !== "string" || !teamId.trim())) {
    throw new ToolInputError("team_id must be a team's id. Call team_list without it to see the ids.");
  }
  if (raw.mine !== undefined && typeof raw.mine !== "boolean") {
    throw new ToolInputError("mine must be true or false.");
  }
  const mine = raw.mine === true;
  if (teamId !== undefined && mine) {
    throw new ToolInputError("Give team_id or mine, not both.");
  }
  return { ...(teamId !== undefined ? { teamId: teamId.trim() } : {}), mine };
}

/** May this caller read the team by its id? In the chat's project, a member of it, or the main agent. */
function mayReadTeam(team: Team, caller: TeamCaller): boolean {
  return (
    caller.isMain ||
    team.projectIds.includes(caller.projectId) ||
    team.members.some((member) => member.agentId === caller.agentKey)
  );
}

export function createTeamListTool(ctx: TeamToolContext) {
  return {
    name: TEAM_LIST_TOOL_NAME,
    label: "List Teams",
    description: TEAM_LIST_TOOL_DESCRIPTION,
    parameters: TEAM_LIST_PARAMETERS,
    async execute(_id: string, raw: Record<string, unknown> | undefined) {
      const caller = resolveTeamCaller(ctx);
      if (caller.sandboxed) {
        return sandboxedTeamRefusal();
      }
      const params = readParams(raw ?? {});
      const view = createTeamViewer(caller);
      if (params.teamId !== undefined) {
        const read = getTeam({ id: params.teamId });
        if (!read.ok) {
          return teamStoreRefusal(read);
        }
        if (!mayReadTeam(read.team, caller)) {
          return toolRefusalResult(
            "team_not_in_project",
            `Team ${params.teamId} is not in this chat's project, and you are not one of its members. Call team_list without team_id for this project's teams, or with mine: true for yours.`,
          );
        }
        return jsonResult({ team: view.team(read.team) });
      }
      if (params.mine) {
        if (!caller.agentKey) {
          return unknownTeamCallerFault();
        }
        const agentKey = caller.agentKey;
        const all = listTeams({});
        if (!all.ok) {
          return teamStoreRefusal(all);
        }
        const teams = all.teams.filter((team) => team.members.some((member) => member.agentId === agentKey));
        return jsonResult({
          agentId: agentKey,
          teams: teams.map(view.team),
          ...(teams.length === 0 ? { note: `${agentKey} is not a member of any team.` } : {}),
        });
      }
      const listed = listTeams({ projectId: caller.projectId });
      if (!listed.ok) {
        return teamStoreRefusal(listed);
      }
      const project = view.project(caller.projectId);
      return jsonResult({
        project,
        teams: listed.teams.map(view.team),
        ...(listed.teams.length === 0
          ? {
              note: caller.isMain
                ? `No team is in project ${project.name} yet. Make one with team_admin (action create).`
                : `No team is in project ${project.name} yet. The main agent makes teams.`,
            }
          : {}),
      });
    },
  };
}
