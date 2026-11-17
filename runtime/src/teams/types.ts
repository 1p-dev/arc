/**
 * Teams (private-repo/1p/plans/teams/PLAN.md): the wire shapes, the names
 * on the wire and the limits. A team is advisory and has no reporting lines:
 * each member is a manager or a worker by its role (`isManagerRole`), and a
 * team needs no manager. Any structure is an arc division's, never a team's.
 *
 * The tables are in `player-one-db/teams-schema.ts`; `store.ts` is the only
 * module that reads or writes them.
 */

/** The `teams.*` gateway methods. */
export const TEAMS_RPC_METHODS = {
  list: "teams.list",
  get: "teams.get",
  create: "teams.create",
  duplicate: "teams.duplicate",
  update: "teams.update",
  delete: "teams.delete",
  memberSet: "teams.member.set",
  memberRemove: "teams.member.remove",
} as const;

export type TeamsRpcMethod = (typeof TEAMS_RPC_METHODS)[keyof typeof TEAMS_RPC_METHODS];

/** `teams.changed { teamIds }`: which teams were written, ids only. */
export const TEAMS_CHANGED_EVENT = "teams.changed";

/** Checked once at the boundary (`validate.ts`, `roster.ts`); counted in characters. */
export const TEAM_LIMITS = {
  name: 80,
  role: 40,
  title: 80,
  summary: 200,
  description: 4000,
  members: 50,
} as const;

/**
 * A team's id: a UUID in lower case, as `crypto.randomUUID` mints it. A caller
 * of `teams.create` may mint its own, so that sending the request again makes
 * no second team (the schema checks it against this pattern).
 */
export const TEAM_ID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * A member's role when none is given. Any text is allowed; manager, worker and
 * specialist are the common ones. A member whose role is manager is a manager
 * and any other is a worker (`isManagerRole`, the test Arc applies to a
 * session's role).
 */
export const DEFAULT_TEAM_MEMBER_ROLE = "worker";

export type TeamMember = {
  agentId: string;
  role: string;
  title: string;
  summary: string;
  description: string;
  position: number;
  /** Present only when the request named a project: is this agent linked to that project? */
  inProject?: boolean;
};

export type Team = {
  id: string;
  name: string;
  summary: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /** Ordered by position, then agentId. */
  members: TeamMember[];
  /** The Default Project first, as `bulkMembership` orders them. */
  projectIds: string[];
};

/** What `teams.member.set` takes for one member, and what `teams.create` takes per member. */
export type TeamMemberInput = {
  agentId: string;
  role?: string;
  title?: string;
  summary?: string;
  description?: string;
  position?: number;
};

export type TeamRefusalCode =
  | "team_not_found"
  | "team_text_invalid"
  | "team_name_taken"
  | "team_too_many_members"
  | "team_member_duplicate"
  | "team_member_not_found"
  | "team_agent_not_registered"
  | "team_agent_not_eligible"
  | "project_not_found"
  | "team_not_in_project";

/** A refusal is a value: the code to branch on and a sentence the caller can act on. */
export type TeamRefusal = {
  ok: false;
  code: TeamRefusalCode;
  message: string;
  /** For `team_text_invalid`, and `team_name_taken` (the name): which field. */
  field?: string;
};

export type TeamAnswer = { ok: true; team: Team } | TeamRefusal;
export type TeamListAnswer = { ok: true; teams: Team[] } | TeamRefusal;
export type TeamDeleteAnswer = { ok: true } | TeamRefusal;

export function teamRefusal(code: TeamRefusalCode, message: string, field?: string): TeamRefusal {
  return { ok: false, code, message, ...(field ? { field } : {}) };
}
