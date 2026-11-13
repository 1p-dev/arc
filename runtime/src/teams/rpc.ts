/**
 * The `teams.*` gateway methods (private-repo/1p/plans/teams/PLAN.md),
 * spread into the core handler table (`gateway/server-methods.ts`) and
 * classified READ (`teams.list`, `teams.get`) and WRITE (the rest) in
 * `gateway/method-scopes.ts`, as `project.*` is.
 *
 * A malformed frame is an `INVALID_REQUEST` error frame; every other answer,
 * refusals included, is a value: `{ ok: true, ... }` with the contract's
 * fields, or `{ ok: false, code, message }` with a sentence the caller can act
 * on, the shape `shares.*` answers in (`sharing/rpc.ts`). Adding a team to a
 * project and removing it are `project.link` and `project.unlink` with
 * `entityType: "team"`; there is no method of their own.
 */

import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { getTeam, listTeams } from "./read.js";
import { TEAMS_RPC_PARAMS as PARAMS } from "./rpc-schema.js";
import { TEAMS_RPC_METHODS, type TeamsRpcMethod } from "./types.js";
import { createTeam, deleteTeam, duplicateTeam, removeTeamMember, setTeamMember, updateTeam } from "./write.js";

type Respond = Parameters<GatewayRequestHandlers[string]>[0]["respond"];

/** Check the params (an error frame when malformed), then answer whatever the body returns. */
function handler<S extends TSchema>(
  method: TeamsRpcMethod,
  schema: S,
  body: (params: Static<S>) => unknown,
): GatewayRequestHandlers[string] {
  return async ({ params: raw, respond }: { params: unknown; respond: Respond }) => {
    const params = raw ?? {};
    if (!Value.Check(schema, params)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params`));
      return;
    }
    try {
      respond(true, await body(params));
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

export function createTeamsHandlers(): GatewayRequestHandlers {
  const M = TEAMS_RPC_METHODS;
  return {
    [M.list]: handler(M.list, PARAMS.list, (p) => listTeams(p)),
    [M.get]: handler(M.get, PARAMS.get, (p) => getTeam(p)),
    [M.create]: handler(M.create, PARAMS.create, (p) => createTeam(p)),
    [M.duplicate]: handler(M.duplicate, PARAMS.duplicate, (p) => duplicateTeam(p)),
    [M.update]: handler(M.update, PARAMS.update, (p) => updateTeam(p)),
    [M.delete]: handler(M.delete, PARAMS.delete, (p) => deleteTeam(p)),
    [M.memberSet]: handler(M.memberSet, PARAMS.memberSet, (p) => setTeamMember(p)),
    [M.memberRemove]: handler(M.memberRemove, PARAMS.memberRemove, (p) => removeTeamMember(p)),
  };
}
