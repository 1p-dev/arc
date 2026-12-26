/**
 * The picks a message brings for its chat (`sessionOverrides`: the account pool, the model, the effort, where it runs
 * and the rest), read and held to the caller's rights in one place for every door that takes them: the `agent` RPC and
 * `chat.send`.
 */
import { asksForAutoRunOn, parseRequestedRunOn } from "../../agents/agent-harness/session-target-decision.js";
import { isRoutingStoreAvailable } from "../../agents/routing/pool-fence-seen.js";
import { normalizeAccountPoolId } from "../../agents/routing/pools-store.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { pickedModelRefusedDetails, picksRefusedDetails } from "../../sessions/picked-model-refused.js";
import { readStartSkills } from "../../sessions/start-skills.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { ErrorCodes, type ErrorShape, errorShape, type SessionsPatchParams } from "../protocol/index.js";
import type { SessionOverrides } from "../protocol/schema/agent.js";
import { mayPickSessionPool } from "./pool-override-caller.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

type Client = GatewayRequestHandlerOptions["client"];

export type StartPicks = {
  /** Every pick the message named, a cleared one (`null`) included. */
  named: string[];
  /** What `sessions.patch` stores: every pick but the three below, which it has no key for. */
  patch?: Partial<SessionsPatchParams>;
  /** Skills the new chat starts with, pinned into its `loadedSkills`. */
  skills?: string[];
  /** The chat's first turn asks the decision model for its model and effort. */
  onAuto: boolean;
  /** Where a new chat runs. */
  runOn?: ChainEntryHarness;
  /** `runOn: "auto"` was asked for in so many words. */
  askedAuto: boolean;
};

export function connectionHasAdminScope(client: Client): boolean {
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

export function mayOverrideModel(client: Client): boolean {
  return connectionHasAdminScope(client) || client?.internal?.allowModelOverride === true;
}

/** Which picks the sender may make. */
export type StartPickRights = { runOn: boolean; model: boolean; pool: boolean };

export function startPickRights(client: Client): StartPickRights {
  return {
    runOn: connectionHasAdminScope(client),
    model: mayOverrideModel(client),
    // The pool is stored as the operator's own choice, so only the owner's own connection may name one, or the queue's
    // dispatch of a row stamped on one (`pool-override-caller.ts`).
    pool: mayPickSessionPool(client),
  };
}

function refuse(message: string, details?: Record<string, unknown>): { ok: false; error: ErrorShape } {
  return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, message, details ? { details } : undefined) };
}

export function readStartPicks(
  overrides: SessionOverrides | undefined,
  rights: StartPickRights,
): { ok: true; picks: StartPicks } | { ok: false; error: ErrorShape } {
  const { skills: rawSkills, autoModel, runOn: rawRunOn, ...stored } = overrides ?? {};
  const runOn = parseRequestedRunOn(rawRunOn);
  if (!runOn.ok) {
    return refuse(runOn.error);
  }
  if (runOn.value !== undefined && !rights.runOn) {
    return refuse("runOn overrides are not authorized for this caller.", picksRefusedDetails("runOn"));
  }
  const skills = readStartSkills(rawSkills);
  if (!skills.ok) {
    return refuse(skills.message);
  }
  const namesModel = stored.model !== undefined;
  if ((autoModel === true || namesModel) && !rights.model) {
    return refuse(
      "provider/model overrides are not authorized for this caller.",
      typeof stored.model === "string" ? pickedModelRefusedDetails(stored.model) : undefined,
    );
  }
  if (autoModel === true && namesModel && stored.model !== null) {
    return refuse("sessionOverrides takes a model or Auto, not both.");
  }
  const namesPool = stored.poolId !== undefined || stored.poolCoversChildren !== undefined;
  if (namesPool && !rights.pool) {
    return refuse("account pool overrides are not authorized for this caller.", picksRefusedDetails("poolId"));
  }
  if (typeof stored.poolId === "string") {
    try {
      normalizeAccountPoolId(stored.poolId);
    } catch {
      return refuse("invalid poolId");
    }
  }
  // Nothing can say what the picked pool holds, and no other pool may pay in its place.
  if (typeof stored.poolId === "string" && !isRoutingStoreAvailable()) {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        "The account pools can't be read now, so the account pool picked for this chat can't be used. Nothing was sent. Try again in a moment.",
        { details: picksRefusedDetails("poolId") },
      ),
    };
  }
  const patch: Record<string, unknown> = Object.fromEntries(
    Object.entries(stored).filter(([, value]) => value !== undefined),
  );
  // `null` clears the pool back to the agent's, project's or Default Pool, as sessions.patch reads it.
  if (patch.poolId !== undefined) {
    patch.poolAssignedBy = "operator";
  }
  return {
    ok: true,
    picks: {
      named: Object.entries(overrides ?? {}).flatMap(([name, value]) => (value === undefined ? [] : [name])),
      ...(Object.keys(patch).length > 0 ? { patch: patch as Partial<SessionsPatchParams> } : {}),
      ...(skills.value ? { skills: skills.value } : {}),
      onAuto: autoModel === true,
      ...(runOn.value ? { runOn: runOn.value } : {}),
      askedAuto: asksForAutoRunOn(rawRunOn),
    },
  };
}

/** The picks that decide where a new chat runs, as `openHarnessAgentChat` takes them. */
export function openingPicks(picks: StartPicks): {
  model?: string;
  effort?: string;
  poolId?: string;
  poolCoversChildren?: boolean;
  requestedHarness?: ChainEntryHarness;
  askedAuto: boolean;
} {
  const { model, thinkingLevel, poolId, poolCoversChildren } = picks.patch ?? {};
  return {
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof thinkingLevel === "string" ? { effort: thinkingLevel } : {}),
    ...(typeof poolId === "string" ? { poolId } : {}),
    ...(typeof poolCoversChildren === "boolean" ? { poolCoversChildren } : {}),
    ...(picks.runOn ? { requestedHarness: picks.runOn } : {}),
    askedAuto: picks.askedAuto,
  };
}

/** Whether the picks change the chat's row, beyond where it runs. */
export function picksChangeRow(picks: StartPicks): boolean {
  return Boolean(picks.patch || picks.skills || picks.onAuto);
}

/** Whether a request names any pick; Auto for where the chat runs is none. */
export function requestNamesPicks(request: { sessionOverrides?: unknown; runOn?: unknown }): boolean {
  const { sessionOverrides, runOn } = request;
  const bag = sessionOverrides && typeof sessionOverrides === "object" ? Object.entries(sessionOverrides) : [];
  return [...bag, ["runOn", runOn] as const].some(
    ([name, value]) => value !== undefined && value !== null && !(name === "runOn" && asksForAutoRunOn(value)),
  );
}

/**
 * `chat.send`'s picks. It also takes where the chat runs as a parameter of its own (`runOn`), which says the same as
 * `sessionOverrides.runOn`; two different answers are refused rather than one of them dropped.
 */
export function readChatSendPicks(
  request: { sessionOverrides?: SessionOverrides; runOn?: string },
  rights: StartPickRights,
): ReturnType<typeof readStartPicks> {
  const { sessionOverrides, runOn } = request;
  if (runOn === undefined) {
    return readStartPicks(sessionOverrides, rights);
  }
  const alsoNamed = sessionOverrides?.runOn;
  if (typeof alsoNamed === "string" && alsoNamed.trim().toLowerCase() !== runOn.trim().toLowerCase()) {
    return refuse("runOn and sessionOverrides.runOn name different places. Nothing was sent. Name one.");
  }
  return readStartPicks({ ...sessionOverrides, runOn }, rights);
}
