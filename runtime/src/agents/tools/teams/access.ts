/**
 * Who may change a team with `team_admin` (private-repo
 * 1p/plans/teams/decisions/2026-nov/general.md, "The main agent, a team's
 * manager and the operator change teams"). In this version:
 *
 *   - the main agent changes any team, and is the only agent that creates or
 *     deletes one;
 *   - a member whose role in a team is `manager` changes that team: its name
 *     and notes, and its members (set_member, remove_member), its own row
 *     included. It does not delete the team;
 *   - nobody else changes a team. The operator does on the Teams page.
 *
 * The role is read from the stored member row and compared as Arc compares a
 * session's role (`isManagerRole`): trimmed, whatever its case, so `Manager`
 * typed on the Teams page is a manager. The refusal says what the stored role
 * is, so the caller can see why.
 *
 * Nothing else is enforced: a team needs no manager, and the main agent may be
 * a member. Pure, over the caller and the team as read; the role is read
 * before the write, outside the store's write lock, which is enough for an
 * advisory record.
 */

import { isManagerRole } from "../../../sessions/session-role.js";
import type { Team } from "../../../teams/types.js";
import type { TeamCaller } from "./caller.js";

/** The role that lets a member change its team. */
export const TEAM_MANAGER_ROLE = "manager";

type Changer = Pick<TeamCaller, "agentKey" | "isMain">;

const OPERATOR_TOO = "or the operator on the Teams page";

/** Null when the caller may create or delete a team; otherwise the sentence to refuse with. */
export function teamLifecycleRefusal(action: "create" | "delete", caller: Changer): string | null {
  if (caller.isMain) {
    return null;
  }
  return action === "create"
    ? `Only the main agent can create a team. Ask the main agent to make it, ${OPERATOR_TOO}.`
    : `Only the main agent can delete a team; a team's manager can change it but not delete it. Ask the main agent, ${OPERATOR_TOO}.`;
}

/** Null when the caller may change this team's name, notes or members; otherwise the sentence to refuse with. */
export function teamChangeRefusal(caller: Changer, team: Pick<Team, "name" | "members">): string | null {
  if (caller.isMain) {
    return null;
  }
  const own = team.members.find((member) => member.agentId === caller.agentKey);
  if (own && isManagerRole(own.role)) {
    return null;
  }
  const managers = team.members.filter((member) => isManagerRole(member.role)).map((member) => member.agentId);
  const who =
    managers.length > 0
      ? `Only the main agent and this team's manager (${managers.join(", ")}) can change it. Ask one of them, ${OPERATOR_TOO}.`
      : `Only the main agent can change it, since it has no member whose role is manager. Ask the main agent, ${OPERATOR_TOO}.`;
  const why = own
    ? `Your role in team ${team.name} is ${own.role}, not ${TEAM_MANAGER_ROLE}, so you cannot change the team.`
    : `You are not a member of team ${team.name}, so you cannot change it.`;
  return `${why} ${who}`;
}
