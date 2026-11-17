/**
 * The `teams.*` params, as TypeBox schemas checked once at the gateway
 * boundary (`rpc.ts`): a frame that does not match is an `INVALID_REQUEST`
 * error, never a refusal. The bounds here only stop a flood; the limits a
 * person meets (a name of 80 characters and the rest, `TEAM_LIMITS`, and a
 * member's position, `roster.ts`) are checked after, so an over-long name or
 * a negative position is answered with a sentence. A caller-minted team id
 * (on `create` and `duplicate`) is the one shape checked here: it is a key,
 * not text a person typed. The objects are closed, so a misspelt key
 * (`agent_id`) is refused rather than silently ignored.
 *
 * `reportsTo` is refused like any unknown key, with the reason in the error:
 * a team has no reporting lines (private-repo
 * 1p/tasks/teams-without-reporting-lines.md), and the Teams page no longer
 * sends it. The retired `team_members.reports_to` column stays for rollback
 * images (`store.ts`).
 */

import { Type } from "@sinclair/typebox";
import { TEAM_ID_PATTERN } from "./types.js";

const Id = Type.String({ minLength: 1, maxLength: 128 });
const Text = Type.String({ maxLength: 20_000 });
const closed = { additionalProperties: false } as const;

const memberFields = {
  agentId: Id,
  role: Type.Optional(Text),
  title: Type.Optional(Text),
  summary: Type.Optional(Text),
  description: Type.Optional(Text),
  position: Type.Optional(Type.Number()),
};

/** Keys these methods once took, with why a frame that still sends one is refused. */
export const RETIRED_TEAMS_RPC_KEYS: Readonly<Record<string, string>> = {
  reportsTo: "a team has no reporting lines, so reportsTo is no longer taken",
};

export const TEAMS_RPC_PARAMS = {
  list: Type.Object({ projectId: Type.Optional(Id) }, closed),
  get: Type.Object({ id: Id, projectId: Type.Optional(Id) }, closed),
  create: Type.Object(
    {
      id: Type.Optional(Type.String({ pattern: TEAM_ID_PATTERN })),
      name: Text,
      summary: Type.Optional(Text),
      description: Type.Optional(Text),
      projectIds: Type.Optional(Type.Array(Id, { maxItems: 200 })),
      members: Type.Optional(Type.Array(Type.Object(memberFields, closed), { maxItems: 200 })),
    },
    closed,
  ),
  // `teamId` is the team to copy; `id` is the copy's own, minted by the caller as on `create`.
  duplicate: Type.Object(
    { teamId: Id, name: Text, id: Type.Optional(Type.String({ pattern: TEAM_ID_PATTERN })) },
    closed,
  ),
  update: Type.Object(
    { id: Id, name: Type.Optional(Text), summary: Type.Optional(Text), description: Type.Optional(Text) },
    closed,
  ),
  delete: Type.Object({ id: Id }, closed),
  memberSet: Type.Object({ teamId: Id, ...memberFields }, closed),
  memberRemove: Type.Object({ teamId: Id, agentId: Id }, closed),
};
