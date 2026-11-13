/**
 * The Teams page's calls: the eight `teams.*` methods and the `teams.changed`
 * event (runtime `runtime/src/teams/`, the build contract's wire shapes).
 *
 * Thin, like `contactsApi.ts`: each function is one `gateway.request` with the
 * runtime's method name and params. What comes back is parsed here, once, into
 * `Team` and `TeamMember`; nothing past this file checks the shape again. The
 * React Query hooks the page reads through are in `pages/teams/team-queries.ts`.
 *
 * A refusal (a loop in "reports to", an agent that cannot be a member, a team
 * that is not there) is a successful frame whose payload is
 * `{ ok: false, code, message, field? }`, the shape `shares.*` answers in
 * (`runtime/src/teams/rpc.ts`). It is thrown here as a `TeamRefusalError`: the
 * sentence to show as given, the code to branch on, and for a text refusal the
 * field it names. A failed frame (malformed params, the store unavailable) is
 * thrown the same way, with the frame's own code.
 */

import type { GatewayClient } from "@/gateway/client";

export type TeamMember = {
  agentId: string;
  /** manager, worker and specialist are the common ones; any text is allowed. */
  role: string;
  /** A short name for what the agent does in this team. */
  title: string;
  summary: string;
  description: string;
  /** The agent id of another member, or null for none. */
  reportsTo: string | null;
  position: number;
  /** Present only when the request named a project: is the agent linked to it? */
  inProject?: boolean;
};

export type Team = {
  id: string;
  name: string;
  summary: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /** Ordered by position, then agent id. */
  members: TeamMember[];
  /** The Default Project first. */
  projectIds: string[];
};

/** `teams.member.set`'s params without `teamId`: the fields given change, the rest stay. */
export type MemberInput = {
  agentId: string;
  role?: string;
  title?: string;
  summary?: string;
  description?: string;
  reportsTo?: string | null;
  position?: number;
};

export type TeamCreateInput = {
  /**
   * The team's id, minted by the caller as a lower-case UUID (`newTeamId`).
   * Sending it again answers the team it made and writes nothing, so a retry
   * after a dropped answer, or a second submit, makes one team.
   */
  id?: string;
  name: string;
  summary?: string;
  description?: string;
  /** None means the Default Project. */
  projectIds?: string[];
  members?: MemberInput[];
};

export type TeamUpdateInput = { name?: string; summary?: string; description?: string };

/**
 * `teams.duplicate`'s params besides the team to copy: the copy's name and, as
 * on create, its id minted by the caller (`newTeamId`), so a resent request
 * answers the copy it made.
 */
export type TeamDuplicateInput = { id?: string; name: string };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseMember(value: unknown): TeamMember | null {
  const row = record(value);
  const agentId = text(row.agentId);
  if (!agentId) return null;
  return {
    agentId,
    role: text(row.role),
    title: text(row.title),
    summary: text(row.summary),
    description: text(row.description),
    reportsTo: typeof row.reportsTo === "string" && row.reportsTo ? row.reportsTo : null,
    position: typeof row.position === "number" && Number.isFinite(row.position) ? row.position : 0,
    ...(typeof row.inProject === "boolean" ? { inProject: row.inProject } : {}),
  };
}

/** The wire boundary for one team. A row with no id is not a team. */
export function parseTeam(value: unknown): Team | null {
  const row = record(value);
  const id = text(row.id);
  if (!id) return null;
  const members = Array.isArray(row.members) ? row.members.map(parseMember).filter((m): m is TeamMember => m !== null) : [];
  const projectIds = Array.isArray(row.projectIds)
    ? row.projectIds.filter((p): p is string => typeof p === "string" && p !== "")
    : [];
  return {
    id,
    name: text(row.name) || id,
    summary: text(row.summary),
    description: text(row.description),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
    members,
    projectIds,
  };
}

/** A refusal from the runtime: its sentence, its code (`team_not_in_project`, ...) and the field it names. */
export class TeamRefusalError extends Error {
  readonly code: string | undefined;
  readonly field: string | undefined;
  /** The runtime answered and said no, as against a frame that failed; asking again gets the same answer. */
  readonly refused: boolean;

  constructor(message: string, code?: string, field?: string, refused = true) {
    super(message);
    this.name = "TeamRefusalError";
    this.code = code || undefined;
    this.field = field || undefined;
    this.refused = refused;
  }
}

/** The refusal code an error carries, if it is a refusal. */
export function teamRefusalCode(error: unknown): string | undefined {
  return error instanceof TeamRefusalError ? error.code : undefined;
}

async function call(gateway: GatewayClient, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await gateway.request(method, params);
  const payload = record(res.payload);
  if (res.ok && payload.ok !== false) return payload;
  if (res.ok) {
    const code = text(payload.code);
    throw new TeamRefusalError(text(payload.message) || code || `${method} was refused`, code, text(payload.field));
  }
  const message = text(payload.message) || res.error?.message || `${method} failed`;
  throw new TeamRefusalError(message, text(payload.code) || res.error?.code, undefined, false);
}

async function teamResult(gateway: GatewayClient, method: string, params: Record<string, unknown>): Promise<Team> {
  const team = parseTeam((await call(gateway, method, params)).team);
  if (!team) throw new Error(`${method} answered without a team`);
  return team;
}

/** Every team, or with `projectId` only the teams in that project, whose members then carry `inProject`. */
export async function listTeams(gateway: GatewayClient, projectId?: string): Promise<Team[]> {
  const data = await call(gateway, "teams.list", projectId ? { projectId } : {});
  return Array.isArray(data.teams) ? data.teams.map(parseTeam).filter((t): t is Team => t !== null) : [];
}

export function getTeam(gateway: GatewayClient, id: string, projectId?: string): Promise<Team> {
  return teamResult(gateway, "teams.get", { id, ...(projectId ? { projectId } : {}) });
}

/** A new team id in the form `teams.create` takes: a UUID in lower case, as `crypto.randomUUID` mints it. */
export function newTeamId(): string {
  return crypto.randomUUID();
}

export function createTeam(gateway: GatewayClient, input: TeamCreateInput): Promise<Team> {
  return teamResult(gateway, "teams.create", { ...input });
}

/**
 * A new team copied from `teamId`: the same agents as members, in the same
 * roles, titles, notes and chart, in the same projects, with no link back.
 */
export function duplicateTeam(gateway: GatewayClient, teamId: string, input: TeamDuplicateInput): Promise<Team> {
  return teamResult(gateway, "teams.duplicate", { teamId, ...input });
}

export function updateTeam(gateway: GatewayClient, id: string, input: TeamUpdateInput): Promise<Team> {
  return teamResult(gateway, "teams.update", { id, ...input });
}

export async function deleteTeam(gateway: GatewayClient, id: string): Promise<void> {
  await call(gateway, "teams.delete", { id });
}

/** Adds the member, or changes only the fields given. */
export function setTeamMember(gateway: GatewayClient, teamId: string, member: MemberInput): Promise<Team> {
  return teamResult(gateway, "teams.member.set", { teamId, ...member });
}

export function removeTeamMember(gateway: GatewayClient, teamId: string, agentId: string): Promise<Team> {
  return teamResult(gateway, "teams.member.remove", { teamId, agentId });
}

/**
 * `teams.changed { teamIds }`: a team or its members were written. A change to
 * which projects a team is in arrives as `projects.updated` instead.
 */
export const TEAMS_CHANGED_EVENT = "teams.changed";

/** The ids a `teams.changed` payload names; none for anything else. */
export function readTeamsChangedIds(payload: unknown): string[] {
  const ids = record(payload).teamIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : [];
}

/** Call `handler` with the team ids of each `teams.changed`. Answers the unsubscribe. */
export function onTeamsChanged(gateway: Pick<GatewayClient, "on">, handler: (teamIds: string[]) => void): () => void {
  return gateway.on(TEAMS_CHANGED_EVENT, (payload) => handler(readTeamsChangedIds(payload)));
}
