/**
 * `team_admin`: make, change and remove teams and their members
 * (private-repo 1p/plans/teams/PLAN.md, "Tools"), modelled on
 * `project_admin`: one tool with an `action`. Deferred: loadable by every
 * active agent (`TOOLS_TEAMS` in `TOOLS_ANY_ACTIVE`), since any of them can be
 * a team's manager, and through the `team-admin-set` toolset; never
 * force-loaded. Who may do what is decided in the tool (`access.ts`), the way
 * `avatar_set` keeps changing another agent's avatar to the main agent.
 *
 * Every write goes through the teams store (`teams/write.ts`), which checks
 * the text, the roster and each new member's agent, refuses with a sentence,
 * and announces `teams.changed` so an open Teams page redraws. The store's
 * sentence reaches the model unchanged.
 *
 * `create` makes the team in the chat's project and nowhere else, as every
 * creation tool does (#629); adding it to more projects is
 * `project_membership` with entity type team. A model can repeat a call, so a
 * second team with the same name in the project is refused with the first
 * one's id. The store's caller-minted `id` is the Teams page's way to the same
 * end and is not offered here. `duplicate` copies a team into the source's
 * projects with the same agents as members and no link back (`duplicateTeam`),
 * so Arc's main chat or a team's manager can clone a division's teams; the
 * store refuses a name a team there already has.
 */

import { sameTeamName } from "../../../teams/names.js";
import { getTeam, listTeams } from "../../../teams/read.js";
import type { Team } from "../../../teams/types.js";
import {
  createTeam,
  deleteTeam,
  duplicateTeam,
  removeTeamMember,
  setTeamMember,
  updateTeam,
} from "../../../teams/write.js";
import { jsonResult } from "../common.js";
import { toolRefusalResult } from "../registry/tool-result.js";
import { teamChangeRefusal, teamDuplicateRefusal, teamLifecycleRefusal } from "./access.js";
import { resolveTeamCaller, type TeamCaller, type TeamToolContext } from "./caller.js";
import { sandboxedTeamRefusal, teamStoreRefusal, unknownTeamCallerFault } from "./refusals.js";
import { readTeamAdminInput, TEAM_ADMIN_PARAMETERS, type TeamAdminInput } from "./team-admin-input.js";
import { createTeamViewer, type TeamViewer } from "./view.js";

export const TEAM_ADMIN_TOOL_NAME = "team_admin";

export const TEAM_ADMIN_TOOL_DESCRIPTION =
  "Make, change and remove teams and their members. create makes a team in this chat's project, with members if given; duplicate copies a team under a new name into its projects, with the same agents in the same roles, titles and notes and no link back, so either can then change alone; update changes its name, summary or description; delete removes it; set_member adds an agent or changes its role, title or notes; remove_member takes it out. A member is a manager or a worker by its role, and a team has no reporting lines. A team's description is markdown on its remit, and a member's is markdown on its role in the team; agents read them when choosing who does the work. The main agent changes any team and is the only one that creates or deletes; a member whose role in a team is manager changes or duplicates that team. A member need not be in the project: the answer warns and says how to add it.";

type Changer = TeamCaller & { agentKey: string };

async function create(input: Extract<TeamAdminInput, { action: "create" }>, caller: Changer, view: TeamViewer) {
  const refused = teamLifecycleRefusal("create", caller);
  if (refused) {
    return toolRefusalResult("team_change_not_allowed", refused);
  }
  const existing = listTeams({ projectId: caller.projectId });
  if (!existing.ok) {
    return teamStoreRefusal(existing);
  }
  const same = existing.teams.find((team) => sameTeamName(team.name, input.name));
  if (same) {
    return toolRefusalResult(
      "team_name_taken",
      `Project ${view.project(caller.projectId).name} already has a team named ${same.name}, id ${same.id}. To change it, call team_admin with action update or set_member and team_id ${same.id}; to make another team, give it another name.`,
    );
  }
  const made = await createTeam({
    name: input.name,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    projectIds: [caller.projectId],
    members: input.members,
  });
  return made.ok ? jsonResult({ team: view.team(made.team) }) : teamStoreRefusal(made);
}

/** Copy a team under a new name. The caller must be the main agent or the team's manager. */
async function duplicate(input: Extract<TeamAdminInput, { action: "duplicate" }>, caller: Changer, view: TeamViewer) {
  const read = getTeam({ id: input.teamId });
  if (!read.ok) {
    return teamStoreRefusal(read);
  }
  const refused = teamDuplicateRefusal(caller, read.team);
  if (refused) {
    return toolRefusalResult("team_change_not_allowed", refused);
  }
  const made = await duplicateTeam({ teamId: read.team.id, name: input.name });
  return made.ok ? jsonResult({ team: view.team(made.team) }) : teamStoreRefusal(made);
}

/** Change one team: update, set_member or remove_member. The caller must be the main agent or the team's manager. */
async function change(
  input: Exclude<TeamAdminInput, { action: "create" | "duplicate" | "delete" }>,
  caller: Changer,
  view: TeamViewer,
) {
  const read = getTeam({ id: input.teamId });
  if (!read.ok) {
    return teamStoreRefusal(read);
  }
  const team: Team = read.team;
  const refused = teamChangeRefusal(caller, team);
  if (refused) {
    return toolRefusalResult("team_change_not_allowed", refused);
  }
  const written =
    input.action === "update"
      ? await updateTeam({
          id: team.id,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
        })
      : input.action === "set_member"
        ? await setTeamMember({ teamId: team.id, ...input.member })
        : await removeTeamMember({ teamId: team.id, agentId: input.agentId });
  return written.ok ? jsonResult({ team: view.team(written.team) }) : teamStoreRefusal(written);
}

async function remove(teamId: string, caller: Changer) {
  const refused = teamLifecycleRefusal("delete", caller);
  if (refused) {
    return toolRefusalResult("team_change_not_allowed", refused);
  }
  const read = getTeam({ id: teamId });
  if (!read.ok) {
    return teamStoreRefusal(read);
  }
  const removed = await deleteTeam({ id: read.team.id });
  return removed.ok ? jsonResult({ deleted: { id: read.team.id, name: read.team.name } }) : teamStoreRefusal(removed);
}

export function createTeamAdminTool(ctx: TeamToolContext) {
  return {
    name: TEAM_ADMIN_TOOL_NAME,
    label: "Manage Teams",
    description: TEAM_ADMIN_TOOL_DESCRIPTION,
    parameters: TEAM_ADMIN_PARAMETERS,
    async execute(_id: string, raw: Record<string, unknown> | undefined) {
      const caller = resolveTeamCaller(ctx);
      if (caller.sandboxed) {
        return sandboxedTeamRefusal();
      }
      if (!caller.agentKey) {
        return unknownTeamCallerFault();
      }
      const changer: Changer = { ...caller, agentKey: caller.agentKey };
      const input = readTeamAdminInput(raw ?? {});
      const view = createTeamViewer(caller);
      if (input.action === "create") {
        return await create(input, changer, view);
      }
      if (input.action === "duplicate") {
        return await duplicate(input, changer, view);
      }
      if (input.action === "delete") {
        return await remove(input.teamId, changer);
      }
      return await change(input, changer, view);
    },
  };
}
