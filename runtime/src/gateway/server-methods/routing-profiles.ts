/**
 * Routing profiles' calls (`agents/routing/profiles.ts`): the one set the Admin › Harnesses page, the agents page and
 * the routing tool all use, so a profile is read and written one way (decision: routing is one store and one set of
 * calls for every surface).
 *
 * - `routing.profiles.list` (READ): every profile, built-in ones first, each with who uses it.
 * - `routing.profiles.set` (ADMIN): one profile's models, name and option at a limit, through the routing table's one
 *   gate (`table-commit.ts`).
 * - `routing.profiles.remove` (ADMIN): a custom profile no one uses, or a built-in one reset to Arc's own models.
 * - `routing.profiles.assign` (ADMIN): an agent's profile, as the operator: a harness agent's through the one check
 *   its settings pass (`agent-harness/update.ts`), any other agent's own route pointed at a custom profile.
 *
 * A profile names models and an option at a limit, never an account: what a harness reaches stays its own list.
 */

import { rosterHarnessOf } from "../../agents/agent-harness/execution-kind.js";
import { getAgentHarness, listAgentHarnesses } from "../../agents/agent-harness/store.js";
import { defaultHarnessUpdateDeps } from "../../agents/agent-harness/update-deps.js";
import { updateHarnessAgent } from "../../agents/agent-harness/update.js";
import { isRoutingProfileId } from "../../agents/routing/profile-id.js";
import {
  type ProfileWriteResult,
  routingProfileUses,
  withRoutingProfile,
  withoutRoutingProfile,
} from "../../agents/routing/profile-writes.js";
import { harnessOfBuiltInProfile, readRoutingProfile, readRoutingProfiles } from "../../agents/routing/profiles.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { commitRoutingTable } from "../../agents/routing/table-commit.js";
import { withRouteAt } from "../../agents/tools/routing-chain-order.js";
import { loadConfig } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { isRoutingOnLimit } from "../../config/types.model-routing.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

/** One write at a time, so two saves cannot read the same table and the later drop the earlier's change. */
let writing: Promise<unknown> = Promise.resolve();

function serially<T>(write: () => Promise<T> | T): Promise<T> {
  const next = writing.then(write, write);
  writing = next.catch(() => undefined);
  return next;
}

function harnessRows() {
  return listAgentHarnesses().map((row) => ({
    agentId: row.agentId,
    harness: row.harness,
    routingProfile: row.routingProfile,
  }));
}

function invalid(respond: RespondFn, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

/** Writes the table a profile write answered, through the one gate; answers the caller. */
function commit(
  respond: RespondFn,
  client: GatewayClient | null | undefined,
  result: ProfileWriteResult,
  answer: () => unknown,
): void {
  if (!result.ok) {
    respond(
      false,
      { error: result.error, message: result.message },
      errorShape(ErrorCodes.INVALID_REQUEST, result.message),
    );
    return;
  }
  const committed = commitRoutingTable(result.table, { byOperator: isOperatorCaller(client) });
  if (committed.ok) {
    respond(true, answer(), undefined);
  } else if (committed.reason === "invalid") {
    invalid(respond, `invalid routing profile: ${committed.message}`);
  } else if (committed.reason === "agent-named-account") {
    respond(
      false,
      { error: "operator_only", message: committed.message },
      errorShape(ErrorCodes.INVALID_REQUEST, committed.message, { details: { error: "operator_only" } }),
    );
  } else {
    const message = committed.introduced[0]?.message ?? "the change introduces new routing errors";
    respond(
      false,
      { error: "invalid_profile", message, introduced: committed.introduced },
      errorShape(ErrorCodes.INVALID_REQUEST, message),
    );
  }
}

/** The profile an agent's own route points at, when it is a profile. */
function laneProfile(table: ModelRoutingConfig, agentId: string): string | undefined {
  const lane = (table.rules ?? []).find(
    (rule) =>
      rule.when.length === 1 &&
      rule.when[0]?.provider === "agent" &&
      rule.when[0]?.value === agentId &&
      "list" in rule.use,
  );
  return lane && "list" in lane.use ? lane.use.list : undefined;
}

export const routingProfilesHandlers: GatewayRequestHandlers = {
  "routing.profiles.list": async ({ respond }) => {
    try {
      const table = readRoutingTable();
      const rows = harnessRows();
      const profiles = readRoutingProfiles({ table, cfg: loadConfig() }).map((profile) => ({
        ...profile,
        usedBy: routingProfileUses(table, profile.id, rows),
      }));
      respond(true, { profiles }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.profiles.set": async ({ params, respond, client }) => {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (params.onLimit !== undefined && !isRoutingOnLimit(params.onLimit)) {
      invalid(respond, "onLimit is fallover or wait.");
      return;
    }
    if (params.label !== undefined && typeof params.label !== "string") {
      invalid(respond, "label is the profile's name.");
      return;
    }
    try {
      await serially(() => {
        const cfg = loadConfig();
        const result = withRoutingProfile(
          readRoutingTable(),
          {
            id,
            ...(params.models === undefined ? {} : { models: params.models as string[] }),
            ...(typeof params.label === "string" ? { label: params.label } : {}),
            ...(isRoutingOnLimit(params.onLimit) ? { onLimit: params.onLimit } : {}),
          },
          cfg,
        );
        commit(respond, client, result, () => ({ profile: readRoutingProfile(id, { cfg }) }));
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.profiles.remove": async ({ params, respond, client }) => {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (!isRoutingProfileId(id)) {
      invalid(respond, "id is a routing profile's id.");
      return;
    }
    try {
      await serially(() => {
        const cfg = loadConfig();
        const result = withoutRoutingProfile(readRoutingTable(), id, harnessRows(), cfg);
        commit(respond, client, result, () => ({
          id,
          ...(harnessOfBuiltInProfile(id)
            ? { reset: true, profile: readRoutingProfile(id, { cfg }) }
            : { removed: true }),
        }));
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.profiles.assign": async ({ params, respond, client }) => {
    const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
    const profile = params.profile === null || params.profile === "" ? null : params.profile;
    if (!agentId || (profile !== null && !isRoutingProfileId(profile))) {
      invalid(respond, "routing.profiles.assign needs agentId and profile: a routing profile's id, or null.");
      return;
    }
    try {
      if (getAgentHarness(agentId)) {
        if (!isOperatorCaller(client)) {
          const message = "Only the operator can assign a harness agent's routing profile through this call.";
          respond(
            false,
            { error: "operator_only", message },
            errorShape(ErrorCodes.INVALID_REQUEST, message, { details: { error: "operator_only" } }),
          );
          return;
        }
        const result = await updateHarnessAgent(
          { agentId, patch: { routingProfile: profile }, editor: { kind: "operator" } },
          defaultHarnessUpdateDeps(),
        );
        if (!result.ok) {
          respond(
            false,
            { error: result.error, message: result.message },
            errorShape(ErrorCodes.INVALID_REQUEST, result.message),
          );
          return;
        }
        respond(true, { agentId, harness: rosterHarnessOf(result.harness), changed: result.changed }, undefined);
        return;
      }
      await serially(() => assignAgentRoute(respond, client, agentId, profile));
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};

/**
 * An agent that runs on Arc's own runner takes a profile as its own route (`{ list: <profile> }`), which the router
 * resolves as any list. Only a custom profile: a built-in one is a harness's rule, which no list names. Clearing it
 * removes the agent's own route only when that route is a profile, so a chain set on its Models tab is never lost.
 */
function assignAgentRoute(
  respond: RespondFn,
  client: GatewayClient | null | undefined,
  agentId: string,
  profile: string | null,
): void {
  const table = readRoutingTable();
  if (profile === null) {
    if (laneProfile(table, agentId) === undefined) {
      respond(true, { agentId, profile: null, changed: [] }, undefined);
      return;
    }
    commit(
      respond,
      client,
      { ok: true, table: withRouteAt(table, `agent:${agentId}`, { models: [] }) as ModelRoutingConfig },
      () => ({
        agentId,
        profile: null,
        changed: ["routingProfile"],
      }),
    );
    return;
  }
  if (harnessOfBuiltInProfile(profile)) {
    const message = `${profile} is a harness's own profile, which only harness agents take. Make a profile of your own with those models for ${agentId}.`;
    respond(false, { error: "builtin_profile", message }, errorShape(ErrorCodes.INVALID_REQUEST, message));
    return;
  }
  if (!table.lists?.[profile]) {
    const message = `There is no routing profile '${profile}'.`;
    respond(false, { error: "unknown_profile", message }, errorShape(ErrorCodes.INVALID_REQUEST, message));
    return;
  }
  commit(
    respond,
    client,
    { ok: true, table: withRouteAt(table, `agent:${agentId}`, { list: profile }) as ModelRoutingConfig },
    () => ({ agentId, profile, changed: ["routingProfile"] }),
  );
}
