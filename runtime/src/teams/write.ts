/**
 * Changing teams: create, duplicate, update, delete, and setting or removing
 * one member.
 * The one path the gateway methods (and the agent tools of the next round)
 * take, so every write is checked the same way and announced once
 * (`teams.changed`).
 *
 * Text and ids are checked first (`validate.ts`, `roster.ts`); a new member's
 * agent is checked against the registration (`eligibility.ts`); the roster
 * rules run inside the write lock (`store.ts`, `changeTeam`). A refusal is a
 * value with a sentence, never a throw. The clock and the registration come
 * in through `deps`, so a test sets them.
 */

import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { liveTeamAgentFacts, teamMemberAgentRefusal, type TeamAgentFacts } from "./eligibility.js";
import { emitTeamsChanged } from "./events.js";
import { teamNameTakenRefusal } from "./names.js";
import { linkNewTeam, teamCopyProjectIds, teamCreationProjectIds, unlinkRemovedTeam } from "./project-links.js";
import { answerTeam, teamNotFound } from "./read.js";
import {
  applyMemberRemove,
  applyMemberSet,
  checkMemberInput,
  checkRoster,
  type CheckedMemberInput,
  type RosterMember,
} from "./roster.js";
import {
  changeTeam,
  copyTeamRecord,
  deleteTeamRecord,
  insertTeamRecord,
  readTeamRecord,
  type TeamChange,
  type TeamRecord,
} from "./store.js";
import {
  teamRefusal,
  type TeamAnswer,
  type TeamDeleteAnswer,
  type TeamMemberInput,
  type TeamRefusal,
} from "./types.js";
import { checkTeamTexts, teamAgentKey } from "./validate.js";

export type TeamWriteDeps = {
  now: () => string;
  agents: () => TeamAgentFacts;
  newId: () => string;
};

const LIVE: TeamWriteDeps = {
  now: () => new Date().toISOString(),
  agents: liveTeamAgentFacts,
  newId: () => randomUUID(),
};

/** The first new member whose agent may not join, as a refusal. */
function firstIneligibleAgent(inputs: readonly CheckedMemberInput[], facts: TeamAgentFacts): TeamRefusal | null {
  for (const input of inputs) {
    const refused = teamMemberAgentRefusal(input.agentId, facts);
    if (refused) {
      return refused;
    }
  }
  return null;
}

/**
 * Make a team, with its first members, in the projects named or the Default
 * Project. `id`, when given, is the caller's own (a UUID, checked at the
 * boundary): a team with that id already there is answered as it is now, and
 * nothing is written or announced, so a resent request makes one team.
 */
export async function createTeam(
  input: {
    id?: string;
    name: string;
    summary?: string;
    description?: string;
    projectIds?: string[];
    members?: TeamMemberInput[];
  },
  deps: TeamWriteDeps = LIVE,
): Promise<TeamAnswer> {
  if (input.id !== undefined) {
    const made = readTeamRecord(input.id);
    if (made) {
      return answerTeam(made);
    }
  }
  const texts = checkTeamTexts(input, ["name", "summary", "description"] as const);
  if (!texts.ok) {
    return texts;
  }
  const projects = teamCreationProjectIds(input.projectIds);
  if (!projects.ok) {
    return projects;
  }
  const checked: CheckedMemberInput[] = [];
  for (const raw of input.members ?? []) {
    const one = checkMemberInput(raw);
    if (!one.ok) {
      return one;
    }
    checked.push(one.value);
  }
  const seen = new Set<string>();
  for (const member of checked) {
    if (seen.has(member.agentId)) {
      return teamRefusal("team_member_duplicate", `${member.agentId} is named twice. Name each member once.`);
    }
    seen.add(member.agentId);
  }
  const members = checked.reduce<RosterMember[]>((roster, member) => applyMemberSet(roster, member), []);
  const refused = checkRoster(members) ?? firstIneligibleAgent(checked, deps.agents());
  if (refused) {
    return refused;
  }
  const id = input.id ?? deps.newId();
  const { name = "", summary = "", description = "" } = texts.values;
  const outcome = await insertTeamRecord({ id, name, summary, description, members }, deps.now(), () =>
    linkNewTeam(id, projects.projectIds),
  );
  if (outcome.kind === "refused") {
    return outcome.refusal;
  }
  if (outcome.kind === "inserted") {
    emitTeamsChanged([id]);
  }
  const record = readTeamRecord(id);
  return record ? answerTeam(record) : teamNotFound(id);
}

/**
 * Copy a team (private-repo 1p/plans/arc/decisions/2026-nov/general.md, "A
 * division or a team clones in one step"): a new team under a new id and the
 * name given, with the source's summary, description, projects and every
 * member, the same agents in the same roles, titles, notes and order. Nothing
 * else is copied and nothing links the copy back, so changing either later
 * leaves the other as it is; the agents are shared, and keep what they learn
 * across both. A name a team in any of those projects already has is refused.
 * The members are copied as they are and not checked again: a member is
 * checked when it joins, and these joined the source. `id`, when given, is the
 * caller's own, as on `createTeam`: a resent duplicate makes one copy.
 */
export async function duplicateTeam(
  input: { teamId: string; name: string; id?: string },
  deps: TeamWriteDeps = LIVE,
): Promise<TeamAnswer> {
  if (input.id !== undefined) {
    const made = readTeamRecord(input.id);
    if (made) {
      return answerTeam(made);
    }
  }
  const texts = checkTeamTexts({ name: input.name }, ["name"] as const);
  if (!texts.ok) {
    return texts;
  }
  const name = texts.values.name ?? "";
  const sourceId = input.teamId.trim();
  const id = input.id ?? deps.newId();
  const outcome = await copyTeamRecord(sourceId, { id, name }, deps.now(), (source) => {
    const projectIds = teamCopyProjectIds(source.id);
    return teamNameTakenRefusal(name, projectIds, id) ?? linkNewTeam(id, projectIds);
  });
  if (outcome.kind === "missing") {
    return teamNotFound(sourceId);
  }
  if (outcome.kind === "refused") {
    return outcome.refusal;
  }
  if (outcome.kind === "copied") {
    emitTeamsChanged([id]);
  }
  const record = readTeamRecord(id);
  return record ? answerTeam(record) : teamNotFound(id);
}

/** Run one change, announce it when something was written, and answer the team as it is now. */
async function writeChange(
  teamId: string,
  decide: (team: TeamRecord) => { write: TeamChange } | { refuse: TeamRefusal },
  deps: TeamWriteDeps,
): Promise<TeamAnswer> {
  const id = teamId.trim();
  const outcome = await changeTeam(id, decide, deps.now());
  if (outcome.kind === "missing") {
    return teamNotFound(id);
  }
  if (outcome.kind === "refused") {
    return outcome.refusal;
  }
  if (outcome.changed) {
    emitTeamsChanged([id]);
  }
  return answerTeam(outcome.team);
}

export async function updateTeam(
  input: { id: string; name?: string; summary?: string; description?: string },
  deps: TeamWriteDeps = LIVE,
): Promise<TeamAnswer> {
  const texts = checkTeamTexts(input, ["name", "summary", "description"] as const);
  if (!texts.ok) {
    return texts;
  }
  return writeChange(input.id, () => ({ write: { fields: texts.values } }), deps);
}

/**
 * Remove a team and its members, then its project links. The links are the
 * projects store's, written in a transaction of its own, so they cannot go in
 * the team's. The team is gone once its row is, so the delete answers ok and
 * is announced even when removing the links then fails: those links name a
 * team that is not there, nothing reads them as a team, and the projects
 * store's orphan purge removes them at the next boot (a project's team count
 * still counts them until then).
 */
export async function deleteTeam(input: { id: string }): Promise<TeamDeleteAnswer> {
  const id = input.id.trim();
  if (!(await deleteTeamRecord(id))) {
    return teamNotFound(id);
  }
  try {
    unlinkRemovedTeam(id);
  } catch (error) {
    createSubsystemLogger("teams").warn(
      `team ${id} was deleted but its project links could not be removed; the next boot's orphan purge removes them: ${formatErrorMessage(error)}`,
    );
  }
  emitTeamsChanged([id]);
  return { ok: true };
}

export async function setTeamMember(
  input: TeamMemberInput & { teamId: string },
  deps: TeamWriteDeps = LIVE,
): Promise<TeamAnswer> {
  const { teamId, ...member } = input;
  const checked = checkMemberInput(member);
  if (!checked.ok) {
    return checked;
  }
  // Read before the lock: the registration is a config read, not 1p.db.
  const facts = deps.agents();
  const eligible = teamMemberAgentRefusal(checked.value.agentId, facts);
  return writeChange(
    teamId,
    (team) => {
      const isNew = !team.members.some((row) => row.agentId === checked.value.agentId);
      if (isNew && eligible) {
        return { refuse: eligible };
      }
      const members = applyMemberSet(team.members, checked.value);
      const refused = checkRoster(members);
      return refused ? { refuse: refused } : { write: { members } };
    },
    deps,
  );
}

export async function removeTeamMember(
  input: { teamId: string; agentId: string },
  deps: TeamWriteDeps = LIVE,
): Promise<TeamAnswer> {
  const agentId = teamAgentKey(input.agentId);
  return writeChange(
    input.teamId,
    (team) => {
      const members = agentId ? applyMemberRemove(team.members, agentId) : null;
      if (!members) {
        return {
          refuse: teamRefusal(
            "team_member_not_found",
            `${input.agentId.trim().slice(0, 80)} is not a member of team ${team.name}.`,
          ),
        };
      }
      return { write: { members } };
    },
    deps,
  );
}
