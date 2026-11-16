/**
 * `team_admin`'s parameters: the schema the model is sent, and the one reading
 * of a call into what the store takes.
 *
 * The schema's bounds only stop a flood. The limits a person meets (a name of
 * 80 characters, a role of 40 and the rest, `TEAM_LIMITS`) are the store's,
 * and an over-long field is answered with its sentence. Every call is checked
 * against the schema before `execute` runs (`tool-arguments.ts`); the reader
 * below still checks each field's type, because a call can reach `execute`
 * another way, and it refuses a parameter the action does not take, so a
 * `name` meant for a member is not quietly read as the team's.
 */

import type { TeamMemberInput } from "../../../teams/types.js";
import { ToolInputError } from "../common.js";

export const TEAM_ADMIN_ACTIONS = ["create", "duplicate", "update", "delete", "set_member", "remove_member"] as const;

export type TeamAdminAction = (typeof TEAM_ADMIN_ACTIONS)[number];

/** Far past any limit the store sets; only a flood is refused here. */
const TEXT_FLOOD = 20_000;
const MEMBERS_FLOOD = 200;

const ID = { type: "string", minLength: 1, maxLength: 128 } as const;
const TEXT = { type: "string", maxLength: TEXT_FLOOD } as const;

/** A member's own fields, with `prefix` naming the action they belong to at the top level. */
function memberFields(prefix: string) {
  return {
    role: {
      ...TEXT,
      description: `${prefix}the member's role in this team, up to 40 characters: manager, worker and specialist are the common ones, any text is allowed, and worker is the default. A role guides the agent; a manager may also change this team.`,
    },
    title: {
      ...TEXT,
      description: `${prefix}a short name for what it does here, such as Legal reviewer; up to 80 characters.`,
    },
    reports_to: {
      ...TEXT,
      description: `${prefix}the agent id of the member it reports to, or an empty string for nobody. No loops.`,
    },
  };
}

const MEMBER_ITEM = {
  type: "object",
  properties: {
    agent_id: { ...ID, description: "The member's agent id." },
    ...memberFields(""),
    summary: { ...TEXT, description: "One line on what it is for in this team; up to 200 characters." },
    description: {
      ...TEXT,
      description:
        "Markdown on this agent's role in the team: what it does here, what it owns, when to give it work. Read by agents choosing who does the work; up to 4,000 characters.",
    },
  },
  required: ["agent_id"],
  additionalProperties: false,
};

export const TEAM_ADMIN_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...TEAM_ADMIN_ACTIONS] },
    team_id: {
      ...ID,
      description: "The team's id (team_list shows it), for every action but create; for duplicate, the team to copy.",
    },
    name: {
      ...TEXT,
      description:
        "create and duplicate (required) and update: the team's name, up to 80 characters. For duplicate, the copy's name, which no team in its projects may have.",
    },
    summary: {
      ...TEXT,
      description:
        "One line, up to 200 characters: the team's for create and update; what the agent is for in this team for set_member.",
    },
    description: {
      ...TEXT,
      description:
        "Markdown, up to 4,000 characters, read by agents choosing who does the work. For create and update it is the team's remit (what it is for, what work belongs to it); for set_member, this agent's role in the team (what it does here, what it owns, when to give it work).",
    },
    members: {
      type: "array",
      maxItems: MEMBERS_FLOOD,
      items: MEMBER_ITEM,
      description:
        "create: the first members, each with agent_id and any of role, title, summary, description, reports_to.",
    },
    agent_id: {
      ...ID,
      description:
        "set_member and remove_member: the member's agent id (agents_list shows them). Sandboxed, customer-facing and system agents cannot be members.",
    },
    ...memberFields("set_member: "),
  },
  required: ["action"],
  additionalProperties: false,
};

export type TeamAdminInput =
  | { action: "create"; name: string; summary?: string; description?: string; members: TeamMemberInput[] }
  | { action: "duplicate"; teamId: string; name: string }
  | { action: "update"; teamId: string; name?: string; summary?: string; description?: string }
  | { action: "delete"; teamId: string }
  | { action: "set_member"; teamId: string; member: TeamMemberInput }
  | { action: "remove_member"; teamId: string; agentId: string };

/** The parameters each action takes besides `action`. */
const TAKES: Readonly<Record<TeamAdminAction, readonly string[]>> = {
  create: ["name", "summary", "description", "members"],
  duplicate: ["team_id", "name"],
  update: ["team_id", "name", "summary", "description"],
  delete: ["team_id"],
  set_member: ["team_id", "agent_id", "role", "title", "summary", "description", "reports_to"],
  remove_member: ["team_id", "agent_id"],
};

const MEMBER_KEYS: readonly string[] = Object.keys(MEMBER_ITEM.properties);

function isAction(value: unknown): value is TeamAdminAction {
  return typeof value === "string" && (TEAM_ADMIN_ACTIONS as readonly string[]).includes(value);
}

/** A text field: absent, or a string; anything else is refused. */
function text(raw: Record<string, unknown>, key: string, where = key): string | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ToolInputError(`${where} must be text.`);
  }
  return value;
}

function present(raw: Record<string, unknown>, key: string, missing: string): string {
  const value = text(raw, key);
  if (value === undefined || !value.trim()) {
    throw new ToolInputError(missing);
  }
  return value;
}

function memberInput(raw: Record<string, unknown>, agentId: string, where: string): TeamMemberInput {
  const role = text(raw, "role", `${where}role`);
  const title = text(raw, "title", `${where}title`);
  const summary = text(raw, "summary", `${where}summary`);
  const description = text(raw, "description", `${where}description`);
  const reportsTo = text(raw, "reports_to", `${where}reports_to`);
  return {
    agentId,
    ...(role !== undefined ? { role } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(reportsTo !== undefined ? { reportsTo } : {}),
  };
}

function membersInput(value: unknown): TeamMemberInput[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new ToolInputError("members must be a list of members, each with agent_id.");
  }
  return value.map((item: unknown, index) => {
    const where = `members[${index}].`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ToolInputError(`members[${index}] must be a member, with agent_id.`);
    }
    const entry = item as Record<string, unknown>;
    const unknownKeys = Object.keys(entry).filter((key) => !MEMBER_KEYS.includes(key));
    if (unknownKeys.length > 0) {
      throw new ToolInputError(
        `members[${index}] does not take ${unknownKeys.join(", ")}; a member takes ${MEMBER_KEYS.join(", ")}.`,
      );
    }
    const agentId = present(entry, "agent_id", `members[${index}] needs agent_id.`);
    return memberInput(entry, agentId, where);
  });
}

function teamTexts(raw: Record<string, unknown>): { name?: string; summary?: string; description?: string } {
  const name = text(raw, "name");
  const summary = text(raw, "summary");
  const description = text(raw, "description");
  return {
    ...(name !== undefined ? { name } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/** Read one call, or throw the `ToolInputError` that says what to give instead. */
export function readTeamAdminInput(raw: Record<string, unknown>): TeamAdminInput {
  const action = raw.action;
  if (!isAction(action)) {
    throw new ToolInputError(`action must be one of ${TEAM_ADMIN_ACTIONS.join(", ")}.`);
  }
  const takes = TAKES[action];
  const extra = Object.keys(raw).filter((key) => key !== "action" && raw[key] !== undefined && !takes.includes(key));
  if (extra.length > 0) {
    throw new ToolInputError(`${action} does not take ${extra.join(", ")}; it takes ${takes.join(", ")}.`);
  }
  if (action === "create") {
    const name = present(raw, "name", "create needs name: the new team's name.");
    return { action, ...teamTexts(raw), name, members: membersInput(raw.members) };
  }
  const teamId = present(raw, "team_id", `${action} needs team_id. team_list shows each team's id.`).trim();
  if (action === "update") {
    const fields = teamTexts(raw);
    if (Object.keys(fields).length === 0) {
      throw new ToolInputError("update needs name, summary or description: the fields to change.");
    }
    return { action, teamId, ...fields };
  }
  if (action === "delete") {
    return { action, teamId };
  }
  if (action === "duplicate") {
    return { action, teamId, name: present(raw, "name", "duplicate needs name: the copy's name.") };
  }
  const agentId = present(raw, "agent_id", `${action} needs agent_id: the member's agent id.`);
  return action === "set_member"
    ? { action, teamId, member: memberInput(raw, agentId, "") }
    : { action, teamId, agentId };
}
