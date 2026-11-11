/**
 * The Teams page's calls: the seven `teams.*` methods and the `teams.changed`
 * event (runtime `runtime/src/teams/`, the build contract's wire shapes).
 *
 * Thin, like `contactsApi.ts`: each function is one `gateway.request` with the
 * runtime's method name and params. What comes back is parsed here, once, into
 * `Team` and `TeamMember`; nothing past this file checks the shape again. The
 * React Query hooks the page reads through are in `pages/teams/team-queries.ts`.
 *
 * A refusal (a loop in "reports to", an agent that cannot be a member, a team
 * that is not there) comes back as an Error carrying the runtime's own
 * sentence, shown as given and never matched on.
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
  name: string;
  summary?: string;
  description?: string;
  /** None means the Default Project. */
  projectIds?: string[];
  members?: MemberInput[];
};

export type TeamUpdateInput = { name?: string; summary?: string; description?: string };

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

async function call(gateway: GatewayClient, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await gateway.request(method, params);
  if (res.ok) return record(res.payload);
  // A deliberate refusal rides the payload as `{ error, message }`, as the
  // project handlers do; its message is the sentence to show.
  const refusal = record(res.payload);
  const message = text(refusal.message) || text(refusal.error) || res.error?.message || `${method} failed`;
  throw new Error(message);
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

export function createTeam(gateway: GatewayClient, input: TeamCreateInput): Promise<Team> {
  return teamResult(gateway, "teams.create", { ...input });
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
