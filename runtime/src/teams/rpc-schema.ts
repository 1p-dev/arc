/**
 * The `teams.*` params, as TypeBox schemas checked once at the gateway
 * boundary (`rpc.ts`): a frame that does not match is an `INVALID_REQUEST`
 * error, never a refusal. The bounds here only stop a flood; the limits a
 * person meets (a name of 80 characters and the rest, `TEAM_LIMITS`) are
 * checked after, so an over-long name is answered with a sentence. The
 * objects are closed, so a misspelt key (`reports_to`) is refused rather than
 * silently ignored.
 */

import { Type } from "@sinclair/typebox";
import { MAX_TEAM_MEMBER_POSITION } from "./roster.js";

const Id = Type.String({ minLength: 1, maxLength: 128 });
const Text = Type.String({ maxLength: 20_000 });
const closed = { additionalProperties: false } as const;

const memberFields = {
  agentId: Id,
  role: Type.Optional(Text),
  title: Type.Optional(Text),
  summary: Type.Optional(Text),
  description: Type.Optional(Text),
  reportsTo: Type.Optional(Type.Union([Id, Type.Null()])),
  position: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_TEAM_MEMBER_POSITION })),
};

export const TEAMS_RPC_PARAMS = {
  list: Type.Object({ projectId: Type.Optional(Id) }, closed),
  get: Type.Object({ id: Id, projectId: Type.Optional(Id) }, closed),
  create: Type.Object(
    {
      name: Text,
      summary: Type.Optional(Text),
      description: Type.Optional(Text),
      projectIds: Type.Optional(Type.Array(Id, { maxItems: 200 })),
      members: Type.Optional(Type.Array(Type.Object(memberFields, closed), { maxItems: 200 })),
    },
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
