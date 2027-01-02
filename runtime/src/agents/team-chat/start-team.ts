/**
 * The core team a session `teammate` start creates works in, and the agent it
 * is started for when the call names none (private-repo/1p/plans/teams/
 * PLAN.md, "Team and role on a chat" and "Placing work"). A team is advice: it
 * says who is considered and what the new chat is told, never who may be
 * started, which the start checks as for any named agent.
 *
 *   - `team` names a team of the chat's project, by id or by name: the new
 *     chat works in it, and with no agent named its members are considered;
 *   - `among`, with no agent named, says whom placement considers;
 *   - a start from a chat in a team, naming none, stays in that team.
 *
 * The new chat's team is the one the work was placed within, else the one
 * named, else its starter's. Its role there is its member's role, never its
 * title, unless the start named one; inside an arc the role is Arc's
 * (`runtime-thread.ts`). A start inside an arc is placed as one outside it is
 * (private-repo 1p/plans/arc/sections/02-the-tree.md, "Positions"): it
 * names the agent, a team, or nothing.
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../../routing/session-key.js";
import { writeSessionCoreTeam } from "../../sessions/session-core-team.js";
import { findTeam, placementUnreadMessage, teamNotFoundMessage, teamRefOf } from "../../teams/placement/scope.js";
import {
  PLACEMENT_AMONG,
  type PlacementAmong,
  type PlacementAnswer,
  type PlacementChoice,
  type PlacementDecidedBy,
  type PlacementOutcome,
  type PlacementScope,
  type TeamRef,
} from "../../teams/placement/types.js";
import { listTeams } from "../../teams/read.js";
import type { Team } from "../../teams/types.js";
import { jsonResult } from "../tools/common.js";
import { senderRedactionFields, type TeamChatRuntimeDeps } from "./runtime-thread.js";
import type { AgentChatRuntimeOptions, AgentChatToolContext } from "./target.js";

const log = createSubsystemLogger("agents/team-chat");

/** As long as `team_list`'s `team_id`: a team's id or its name. */
const TEAM_REF_MAX_LENGTH = 128;

/** The production half of `TeamChatRuntimeDeps.teams`; placement loads only when work is placed. */
export const START_TEAM_DEPS: TeamChatRuntimeDeps["teams"] = {
  list: (projectId) => {
    const listed = listTeams({ projectId });
    return listed.ok ? listed.teams : [];
  },
  writeSessionTeam: writeSessionCoreTeam,
  place: async (request): Promise<PlacementAnswer> => {
    try {
      return await (await import("../../teams/placement/placement.runtime.js")).placeWork(request);
    } catch (error) {
      // The service answers its own failures; this is it not loading at all.
      const reason = formatErrorMessage(error);
      log.warn("team chat: placement could not run", { evt: "start-team-placement-failed", error: reason });
      return { ok: false, message: placementUnreadMessage(reason) };
    }
  },
};

/** One agent as the result names it: by id, with its team's name and its role there. */
type ChoiceView = { agentId: string; team?: string; role?: string; fit?: number };

/** What placement did, as the start's result says it. */
export type PlacementView = {
  chosen?: ChoiceView;
  decidedBy: PlacementDecidedBy;
  model?: string;
  considered: string;
  /** Who came after the chosen one. */
  next?: ChoiceView[];
  /** With no clear fit: the closest. */
  closest?: ChoiceView[];
  note?: string;
  notInProject?: string;
};

export type StartTeam = {
  /** The agent the chat is started for: the one named, or the one placement chose. */
  agentId: string;
  coreTeam?: TeamRef;
  memberRole?: string;
  placement?: PlacementView;
};

type Refused = { ok: false; result: ReturnType<typeof jsonResult> };

function refuse(error: string): Refused {
  return { ok: false, result: jsonResult({ status: "error", error }) };
}

function readTeamArgs(args: Record<string, unknown>): { ok: true; team?: string; among?: PlacementAmong } | Refused {
  const team = args.team == null ? undefined : typeof args.team === "string" ? args.team.trim() : "";
  if (team !== undefined && (!team || team.length > TEAM_REF_MAX_LENGTH)) {
    return refuse("team must be a team's id or name, from team_list. An arc's own division is arcDivision, not team.");
  }
  const among = args.among == null ? undefined : args.among;
  if (among !== undefined && !(PLACEMENT_AMONG as readonly unknown[]).includes(among)) {
    return refuse('among must be "team", "my_teams" or "any".');
  }
  if (team !== undefined && among !== undefined) {
    return refuse("Give team or among, not both: team names the one team whose members are considered.");
  }
  return { ok: true, ...(team ? { team } : {}), ...(among ? { among: among as PlacementAmong } : {}) };
}

/** The agent started into `team`: the team, and its member's role there when it is one. */
function startInTeam(agentId: string, team: Team | undefined): StartTeam {
  const key = normalizeAgentId(agentId);
  const member = team?.members.find((candidate) => candidate.agentId === key);
  return {
    agentId,
    ...(team ? { coreTeam: teamRefOf(team) } : {}),
    ...(member?.role ? { memberRole: member.role } : {}),
  };
}

function choiceView(choice: PlacementChoice): ChoiceView {
  return {
    agentId: choice.agentId,
    ...(choice.team ? { team: choice.team.name } : {}),
    ...(choice.role ? { role: choice.role } : {}),
    ...(choice.fit !== undefined ? { fit: choice.fit } : {}),
  };
}

/** The teams considered, as the result names them. */
function teamsText(scope: PlacementScope): string {
  const names = scope.teams.map((team) => team.name).join(", ");
  return scope.among === "my_teams" ? `your teams (${names})` : `team ${names}`;
}

function consideredText(scope: PlacementScope): string {
  const who = scope.among === "any" ? "every agent you can start in this project" : teamsText(scope);
  return scope.uncapped ? `${who}: the first ${scope.candidates.length} of ${scope.uncapped}` : who;
}

/**
 * Why the work went to the fallback, what became of it, and the wider choice
 * the caller can make: without `team`, which never goes beside `among`.
 */
function fallbackNote(outcome: PlacementOutcome, teamNamed: boolean): string | undefined {
  const fallback = outcome.fallback;
  if (!fallback) {
    return undefined;
  }
  const noOne =
    outcome.scope.among === "any" ? "No agent you can start in this project" : `No one in ${teamsText(outcome.scope)}`;
  const why =
    fallback.reason === "no-fit"
      ? `${noOne} clearly fits this work`
      : fallback.reason === "no-candidates"
        ? `${noOne} can be started for this work`
        : fallback.reason === "not-scored"
          ? `${noOne} was scored: the model's answer named no one`
          : `Placement could not ask a model (${fallback.detail ?? "none answered"})`;
  const then = outcome.chosen
    ? ", so General was started as the fallback."
    : ", and General, the fallback, cannot be started from here, so nothing was started. Name the agent with agentId to start one.";
  // A wider choice is worth naming when the scope, not the model, was why. The narrower
  // ones come first: a team the caller names (any team of the project, not only its own),
  // then the wider scopes narrowest first, so `any`, every agent, is the last offered.
  const scopes = outcome.scope.wider.map((among) => `"${among}"`).join(" or ");
  const wider =
    (fallback.reason === "no-fit" || fallback.reason === "no-candidates") && outcome.scope.wider.length > 0
      ? ` For a wider choice, start again ${
          teamNamed
            ? "with another team in team (team_list), or without team, with"
            : "with a team named in team (team_list), or with"
        } among ${scopes}.`
      : "";
  return `${why}${then}${wider}`;
}

function notInProjectLine(missing: PlacementScope["notInProject"], callerIsMain: boolean): string {
  const who = missing.map(({ agentId, team }) => `${agentId} (${team.name})`).join(", ");
  return `Not considered, as they are not in this project: ${who}. ${callerIsMain ? "Add" : "Ask the main agent to add"} an agent to the project with project_membership (action add, entity_type agent).`;
}

/** Who was chosen, from which team and as what, which path decided, who came next, and what was left out. */
export function placementView(outcome: PlacementOutcome, callerAgentId: string, teamNamed: boolean): PlacementView {
  const listed = outcome.next.map(choiceView);
  const note = fallbackNote(outcome, teamNamed);
  return {
    ...(outcome.chosen ? { chosen: choiceView(outcome.chosen) } : {}),
    decidedBy: outcome.decidedBy,
    ...(outcome.model ? { model: outcome.model } : {}),
    considered: consideredText(outcome.scope),
    ...(listed.length > 0 ? (outcome.fallback ? { closest: listed } : { next: listed }) : {}),
    ...(note ? { note } : {}),
    ...(outcome.scope.notInProject.length > 0
      ? { notInProject: notInProjectLine(outcome.scope.notInProject, callerAgentId === DEFAULT_AGENT_ID) }
      : {}),
  };
}

/** The project's agents and teams, or why they could not be read. */
function readProjectTeams(
  context: AgentChatToolContext,
  deps: TeamChatRuntimeDeps,
):
  | { ok: true; project: ReturnType<TeamChatRuntimeDeps["resolveAgentProjectScope"]>; teams: readonly Team[] }
  | { ok: false; reason: string } {
  try {
    const project = deps.resolveAgentProjectScope({
      cfg: context.cfg,
      requesterSessionKey: context.requesterSessionKey,
      requesterAgentId: context.requesterAgentId,
    });
    return { ok: true, project, teams: deps.teams.list(project.projectId) };
  } catch (error) {
    return { ok: false, reason: formatErrorMessage(error) };
  }
}

/**
 * The agent a start is for and the team it works in, or the result that ends
 * the start: a refusal, or placement with no one to start.
 */
export async function resolveStartTeam(params: {
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
  options: AgentChatRuntimeOptions;
  /**
   * The new chat is filed in a project other than the starter's (`start-project.ts`), with its agent named: the
   * starter's team is a team of the starter's project, so the session joins none. The project's own teams are the
   * new chat's own to join later.
   */
  filedElsewhere?: boolean;
}): Promise<{ ok: true; value: StartTeam } | Refused> {
  const { args, context, deps, options } = params;
  const shape = readTeamArgs(args);
  if (!shape.ok) {
    return shape;
  }
  const named = typeof args.agentId === "string" ? args.agentId.trim() : "";
  if (params.filedElsewhere && named) {
    return { ok: true, value: { agentId: named } };
  }
  if (named && shape.among) {
    return refuse(
      `among says whom placement considers when no agent is named, so it does not go with agentId. Leave among out to start ${named}, or agentId out to place the work.`,
    );
  }
  // The starter's own row, read as the requester check reads it.
  const starterTeamId = context.loadSessionEntry(context.requesterSessionKey).entry?.team?.trim() || undefined;
  if (named && !shape.team && !starterTeamId) {
    return { ok: true, value: { agentId: named } };
  }
  const read = readProjectTeams(context, deps);
  if (!read.ok) {
    // A team is advice: a start that names its agent goes ahead in no team,
    // as it did before teams; one that is to be placed has no one to place among.
    log.warn("team chat: a start's teams could not be read", {
      evt: "start-team-unread",
      named: Boolean(named),
      error: read.reason,
    });
    return named ? { ok: true, value: { agentId: named } } : refuse(placementUnreadMessage(read.reason));
  }
  const { project, teams } = read;
  const namedTeam = shape.team ? findTeam(teams, shape.team) : undefined;
  const starterTeam = starterTeamId ? teams.find((team) => team.id === starterTeamId) : undefined;
  if (named) {
    if (shape.team && !namedTeam) {
      return refuse(teamNotFoundMessage(shape.team));
    }
    return { ok: true, value: startInTeam(named, namedTeam ?? starterTeam) };
  }
  const caller = normalizeAgentId(context.requesterAgentId);
  const brief = typeof args.message === "string" ? args.message : "";
  const placementBrief = redactSensitiveText(brief);
  const answer = await deps.teams.place({
    brief: {
      // The recipient gets the brief as written. The placement model only picks who, so a key in it stays hidden there.
      message: placementBrief,
      ...(typeof args.title === "string" ? { title: args.title } : {}),
      ...(typeof args.description === "string" ? { description: args.description } : {}),
    },
    ...(shape.team ? { team: shape.team } : {}),
    ...(shape.among ? { among: shape.among } : {}),
    teams,
    callerAgentId: caller,
    ...(starterTeam ? { chatTeamId: starterTeam.id } : {}),
    projectAgents: project.agentIds,
    mayStart: (agentId) => context.a2aPolicy.isAllowed(caller, agentId),
    model: {
      agentId: caller,
      sessionKey: context.requesterSessionKey,
      config: context.cfg,
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.modelProvider ? { modelProvider: options.modelProvider } : {}),
      ...(options.modelId ? { modelId: options.modelId } : {}),
    },
  });
  if (!answer.ok) {
    return refuse(answer.message);
  }
  const placement = placementView(answer.outcome, caller, shape.team !== undefined);
  const chosen = answer.outcome.chosen;
  if (!chosen) {
    return {
      ok: false,
      result: jsonResult({ status: "not_placed", placement, ...senderRedactionFields(placementBrief !== brief) }),
    };
  }
  const placedTeam = chosen.team ? teams.find((team) => team.id === chosen.team?.id) : undefined;
  return { ok: true, value: { ...startInTeam(chosen.agentId, placedTeam ?? namedTeam ?? starterTeam), placement } };
}
