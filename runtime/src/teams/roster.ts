/**
 * A team's roster as a value: checking a member's input, adding or changing
 * one member, removing one, and the rules a whole roster must keep. Pure; the
 * store runs these inside its write lock (`store.ts`, `changeTeam`), so two
 * calls at once cannot each pass a check the other breaks.
 *
 * The rules: at most `TEAM_LIMITS.members` members, and one row an agent.
 * Nothing else is enforced: a team has no reporting lines, needs no manager,
 * and a role guides without binding.
 */

import { DEFAULT_TEAM_MEMBER_ROLE, TEAM_LIMITS, teamRefusal, type TeamMemberInput, type TeamRefusal } from "./types.js";
import { checkTeamTexts, teamAgentKey } from "./validate.js";

export type RosterMember = {
  agentId: string;
  role: string;
  title: string;
  summary: string;
  description: string;
  position: number;
};

/** A member's input after its text and ids were checked: keys are row keys. */
export type CheckedMemberInput = {
  agentId: string;
  role?: string;
  title?: string;
  summary?: string;
  description?: string;
  position?: number;
};

/** The highest position a member may be given; far past any chart. */
export const MAX_TEAM_MEMBER_POSITION = 100_000;

export function checkMemberInput(raw: TeamMemberInput): { ok: true; value: CheckedMemberInput } | TeamRefusal {
  const agentId = teamAgentKey(raw.agentId);
  if (!agentId) {
    return teamRefusal(
      "team_agent_not_registered",
      `"${raw.agentId.trim().slice(0, 80)}" is not an agent id. Use the id of a registered agent.`,
    );
  }
  const texts = checkTeamTexts(raw, ["role", "title", "summary", "description"] as const);
  if (!texts.ok) {
    return texts;
  }
  const value: CheckedMemberInput = { agentId, ...texts.values };
  if (value.role === "") {
    // An empty role is no role: the member is the default again.
    value.role = DEFAULT_TEAM_MEMBER_ROLE;
  }
  if (raw.position !== undefined) {
    if (!Number.isInteger(raw.position) || raw.position < 0 || raw.position > MAX_TEAM_MEMBER_POSITION) {
      return teamRefusal(
        "team_text_invalid",
        `position must be a whole number from 0 to ${MAX_TEAM_MEMBER_POSITION}.`,
        "position",
      );
    }
    value.position = raw.position;
  }
  return { ok: true, value };
}

/** Add the member, or change the fields the input gives. A new member goes last unless a position is given. */
export function applyMemberSet(members: readonly RosterMember[], input: CheckedMemberInput): RosterMember[] {
  const current = members.find((member) => member.agentId === input.agentId);
  if (current) {
    return members.map((member) => (member === current ? withInput(member, input) : member));
  }
  const last = members.reduce((max, member) => Math.max(max, member.position), -1);
  const added = withInput(
    {
      agentId: input.agentId,
      role: DEFAULT_TEAM_MEMBER_ROLE,
      title: "",
      summary: "",
      description: "",
      position: Math.min(last + 1, MAX_TEAM_MEMBER_POSITION),
    },
    input,
  );
  return [...members, added];
}

function withInput(member: RosterMember, input: CheckedMemberInput): RosterMember {
  return {
    ...member,
    ...(input.role !== undefined ? { role: input.role } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.position !== undefined ? { position: input.position } : {}),
  };
}

/** The roster without the member; null when it is not a member. */
export function applyMemberRemove(members: readonly RosterMember[], agentId: string): RosterMember[] | null {
  if (!members.some((member) => member.agentId === agentId)) {
    return null;
  }
  return members.filter((member) => member.agentId !== agentId);
}

/** The first rule the roster breaks, as a refusal, or null when it keeps them all. */
export function checkRoster(members: readonly Pick<RosterMember, "agentId">[]): TeamRefusal | null {
  if (members.length > TEAM_LIMITS.members) {
    return teamRefusal(
      "team_too_many_members",
      `A team can have at most ${TEAM_LIMITS.members} members. Remove one first, or make a second team.`,
    );
  }
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.agentId)) {
      return teamRefusal("team_member_duplicate", `${member.agentId} is named twice. Name each member once.`);
    }
    seen.add(member.agentId);
  }
  return null;
}
