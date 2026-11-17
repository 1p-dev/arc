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
 *
 * `show` with `team_id` shows the team to the person as well (private-repo
 * 1p/tasks/teams-without-reporting-lines.md): `chat` draws the live team view
 * under this call in the web chat, which reads the call's `shown`; `tab` opens
 * the team's tab beside the chat, or brings it forward, through the panels
 * service. Both stay live, redrawn on each `teams.changed`, so a team being
 * built grows in front of the person. A turn on a channel draws nothing, and
 * the result says to put the team in words. Showing reads the team by the
 * same rule as reading it.
 *
 * A shown team's answer leads with `shown` and then the team, its id first,
 * so a cut that keeps the head (history's 100,000 characters, a live result's
 * cut) keeps what the chat reads to draw it after a reload. The chat draws the
 * team live from `teams.get` and reads nothing else from the answer, so a
 * `chat` answer leaves out the members' descriptions (up to 4,000 characters
 * each, 50 members), and its details carry only `shown` and the team's id
 * rather than the answer a second time. The history's 128 KiB row cap counts
 * the stored row, text and details together, in bytes, and drops a row past
 * it whole: so trimmed, a full team stays under it in any script.
 */

import { getPanelsService, type PanelsService } from "../../../panels/service.js";
import { fitPanelTitle } from "../../../panels/state.js";
import { getTeam, listTeams, mayReadTeam } from "../../../teams/read.js";
import type { Team } from "../../../teams/types.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../utils/message-channel.js";
import { jsonResult, textResult, ToolInputError } from "../common.js";
import { toolRefusalResult } from "../registry/tool-result.js";
import { resolveTeamCaller, type TeamToolContext } from "./caller.js";
import { sandboxedTeamRefusal, teamStoreRefusal, unknownTeamCallerFault } from "./refusals.js";
import { createTeamViewer, type TeamView } from "./view.js";

export const TEAM_LIST_TOOL_NAME = "team_list";

export const TEAM_LIST_TOOL_DESCRIPTION =
  "List the teams in this chat's project with their members: each member's role, title, notes, and whether it is in the project (if not, a warning says how to add it). A member is a manager or a worker by its role, and a team has no reporting lines. A team's description is markdown on its remit, and a member's is markdown on its role in the team; you read them when choosing who does the work. team_id reads one team; with show, the person sees it too, live: chat draws it in your reply, tab opens it in a tab beside the chat. mine: true lists the teams you are a member of, in every project. A team is advice for choosing who does a piece of work, and binds no one.";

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
    show: {
      type: "string",
      enum: ["chat", "tab"],
      description:
        "With team_id: show the team to the person as its managers and workers, live, so it grows as you change it. chat: drawn under this call in your reply; this answer leaves out the members' descriptions. tab: in a tab beside the chat (brought forward if it is open), for a team you are building. Web chat only.",
    },
  },
  additionalProperties: false,
} as const;

export type TeamShow = "chat" | "tab";

type TeamListParams = { teamId?: string; mine: boolean; show?: TeamShow };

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
  const show = raw.show;
  if (show !== undefined && show !== "chat" && show !== "tab") {
    throw new ToolInputError('show must be "chat" or "tab".');
  }
  if (show !== undefined && teamId === undefined) {
    throw new ToolInputError("show needs team_id: the team to show. Call team_list without show to find its id.");
  }
  return { ...(teamId !== undefined ? { teamId: teamId.trim() } : {}), mine, ...(show ? { show } : {}) };
}

/** Where a team was shown: `shown` and the tab lead the answer, and the note follows the team. */
type ShowAnswer = { shown?: TeamShow; tabId?: string; note: string };

/** The team as a `chat` answer gives it: without the members' descriptions, which the chat does not read. */
function withoutMemberDescriptions(team: TeamView): TeamView {
  return { ...team, members: team.members.map(({ description: _description, ...member }) => member) };
}

/** What `show` adds to the answer: where the team is shown, its tab, or why it is not. */
async function showTeam(
  team: Team,
  show: TeamShow,
  ctx: TeamToolContext,
  panels: () => PanelsService,
): Promise<ShowAnswer> {
  if (ctx.messageChannel && ctx.messageChannel !== INTERNAL_MESSAGE_CHANNEL) {
    return { note: "This channel cannot draw a team. Put the team in words in your reply." };
  }
  if (show === "chat") {
    return {
      shown: "chat",
      note: "The person sees the team under this call, kept up to date as it changes. Members' descriptions are left out here: team_list with team_id alone reads them.",
    };
  }
  const sessionKey = ctx.sessionKey ?? "";
  if (!sessionKey) {
    return { note: "This run has no chat to open a tab in. Put the team in words in your reply." };
  }
  const opened = await panels().open({
    sessionKey,
    kind: "team",
    title: fitPanelTitle(team.name, "Team"),
    source: { teamId: team.id },
    opener: { actor: "agent", workspace: { sessionKey, agentId: ctx.agentId, sandboxed: ctx.sandboxed } },
  });
  if (!opened.ok) {
    return { note: `The team is not shown: ${opened.message}` };
  }
  return {
    shown: "tab",
    tabId: opened.change.tab.id,
    note: "The team is in a tab beside the chat and redraws as you change it.",
  };
}

export function createTeamListTool(ctx: TeamToolContext, panels: () => PanelsService = getPanelsService) {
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
        if (!params.show) {
          return jsonResult({ team: view.team(read.team) });
        }
        const { note, ...where } = await showTeam(read.team, params.show, ctx, panels);
        if (where.shown === "chat") {
          const answer = { ...where, team: withoutMemberDescriptions(view.team(read.team)), note };
          return textResult(JSON.stringify(answer, null, 2), { shown: "chat", teamId: read.team.id });
        }
        return jsonResult({ ...where, team: view.team(read.team), note });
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
