/**
 * The `teams.*` gateway methods (private-repo/1p/plans/teams/PLAN.md),
 * spread into the core handler table (`gateway/server-methods.ts`) and
 * classified READ (`teams.list`, `teams.get`) and WRITE (the rest) in
 * `gateway/method-scopes.ts`, as `project.*` is.
 *
 * A malformed frame is an `INVALID_REQUEST` error frame that names its first
 * fault and where it is (and, for a retired key such as `reportsTo`, why it
 * went); every other answer, refusals included, is a value: `{ ok: true, ... }`
 * with the contract's fields, or `{ ok: false, code, message }` with a
 * sentence the caller can act on, the shape `shares.*` answers in
 * (`sharing/rpc.ts`). Adding a team to a project and removing it are
 * `project.link` and `project.unlink` with `entityType: "team"`; there is no
 * method of their own.
 */

import type { Static, TSchema } from "@sinclair/typebox";
import { Value, ValueErrorType } from "@sinclair/typebox/value";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { getTeam, listTeams } from "./read.js";
import { TEAMS_RPC_PARAMS as PARAMS, RETIRED_TEAMS_RPC_KEYS } from "./rpc-schema.js";
import { TEAMS_RPC_METHODS, type TeamsRpcMethod } from "./types.js";
import { echoTeamText } from "./validate.js";
import { createTeam, deleteTeam, duplicateTeam, removeTeamMember, setTeamMember, updateTeam } from "./write.js";

type Respond = Parameters<GatewayRequestHandlers[string]>[0]["respond"];

/** The longest path an error echoes, in characters: the caller's own keys, cut so a flood of them is not sent back. */
const MAX_ERROR_PATH = 120;

/** What is wrong with a malformed frame: its first fault and where, and for a retired key why it went. */
function invalidParamsMessage(method: TeamsRpcMethod, schema: TSchema, params: unknown): string {
  const fault = Value.Errors(schema, params).First();
  if (!fault) {
    return `invalid ${method} params`;
  }
  const path = echoTeamText(fault.path || "/", MAX_ERROR_PATH);
  const key = fault.path.slice(fault.path.lastIndexOf("/") + 1);
  const retired = Object.hasOwn(RETIRED_TEAMS_RPC_KEYS, key) ? RETIRED_TEAMS_RPC_KEYS[key] : undefined;
  if (fault.type === ValueErrorType.ObjectAdditionalProperties && retired) {
    return `invalid ${method} params: ${path}: ${retired}`;
  }
  return `invalid ${method} params: ${path}: ${fault.message.charAt(0).toLowerCase()}${fault.message.slice(1)}`;
}

/** Check the params (an error frame when malformed), then answer whatever the body returns. */
function handler<S extends TSchema>(
  method: TeamsRpcMethod,
  schema: S,
  body: (params: Static<S>) => unknown,
  opts?: { ownerOnly?: boolean },
): GatewayRequestHandlers[string] {
  return async ({
    params: raw,
    respond,
    client,
  }: {
    params: unknown;
    respond: Respond;
    client?: GatewayClient | null;
  }) => {
    if (opts?.ownerOnly && client && !isOwnerOperatorCaller(client)) {
      respond(true, {
        ok: false,
        code: "owner_only",
        message: "Only an owner connection may modify teams.",
      });
      return;
    }
    const params = raw ?? {};
    if (!Value.Check(schema, params)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, invalidParamsMessage(method, schema, params)));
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
    [M.create]: handler(M.create, PARAMS.create, (p) => createTeam(p), { ownerOnly: true }),
    [M.duplicate]: handler(M.duplicate, PARAMS.duplicate, (p) => duplicateTeam(p), { ownerOnly: true }),
    [M.update]: handler(M.update, PARAMS.update, (p) => updateTeam(p), { ownerOnly: true }),
    [M.delete]: handler(M.delete, PARAMS.delete, (p) => deleteTeam(p), { ownerOnly: true }),
    [M.memberSet]: handler(M.memberSet, PARAMS.memberSet, (p) => setTeamMember(p), { ownerOnly: true }),
    [M.memberRemove]: handler(M.memberRemove, PARAMS.memberRemove, (p) => removeTeamMember(p), { ownerOnly: true }),
  };
}
