import { readOperatorDisable } from "../../agents/auth-profiles/operator-disable.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import {
  modelKey,
  readOperatorDisabledProviderIds,
  normalizeProviderIdForAuth,
} from "../../agents/model-selection.js";
import { readUnavailableModels } from "../../agents/routing/store.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import {
  clearAllFaults,
  clearFault,
  installAvailabilityFaultHook,
  installDispatchFaultHook,
  listFaults,
  listRecentFaults,
  registerFaultAvailabilityProbe,
  registerFaultExpiryReporter,
  setFault,
  type FaultEntity,
} from "../../faults/injection-store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

/**
 * Fault-injection admin surface (W5). Sets a provider, account or model into a
 * canonical failure state so real routing and fallover can be observed on a
 * live instance. All three methods gate ADMIN in method-scopes.ts: injection
 * changes live routing for the whole instance, which is more than the
 * WRITE-grade reversible lift of cooldowns.clear.
 *
 * Everything here is in-memory and TTL-bound (faults/injection-store.ts); a
 * restart is always a full reset. Every set, clear and expiry is logged at
 * info with who and why, per the operator's loudly-logged ruling.
 *
 * Design of record: planning/single-source-of-truth/fault-injection-spec.md
 * section 6.
 */

const log = createSubsystemLogger("faults");

let runtimeWired = false;

/** Idempotent: hook the canon dispatch seam and the expiry reporter the first
 * time the surface is actually used, so instances that never drill pay
 * nothing on the dispatch path. */
function ensureFaultRuntimeWired(): void {
  if (runtimeWired) {
    return;
  }
  runtimeWired = true;
  installDispatchFaultHook();
  installAvailabilityFaultHook();
  registerFaultAvailabilityProbe(maskProbe);
  registerFaultExpiryReporter((record, lifetimeMs) => {
    log.info("fault expired", {
      evt: "fault.expired",
      fault: record.id,
      entity: entityLabel(record.entity),
      state: record.state,
      reason: record.reason,
      lifetimeMs,
    });
  });
}

export const __testing = {
  resetWiringForTest() {
    runtimeWired = false;
  },
};

/**
 * Does a durable disable already stop this entity serving, so that the drill
 * about to be armed would exercise nothing (spec section 7, rule 3)?
 *
 * One rule governs all three arms: **read exactly what enforcement reads**.
 * That is what makes an answer of "clear" a fact rather than an assumption,
 * and it is why a store that fails open answers "clear" rather than "unknown":
 * if the enforcement path sees no disable, no disable is masking the drill.
 * A read that THROWS is different -- nothing was established, so those return
 * null and the caller reports "unknown" (#519: the two must not be conflated,
 * which is the whole point of the three-state check).
 *
 * The provider and model arms are new (#519). Their absence was not neutral:
 * a model-level drill on a model carrying a stale `routing_unavailable` row
 * is vacuous -- the model is skipped at compile, so nothing the operator
 * arranged is ever reached -- and for an entire round the check that exists to
 * say so answered "unknown" instead. That is the arranged-but-unreached
 * failure the three-state design was built to catch, and it went uncaught.
 */
function maskProbe(
  entity: FaultEntity,
): { disabled: true; by: string; detail?: string } | { disabled: false } | null {
  try {
    switch (entity.kind) {
      case "account": {
        // Account operator intent, rulings 19/21. The AGENT disable arm of the
        // canon verdict outranks a drill too, but has no durable store key yet
        // (canon `AgentDisable` has no writer), so there is nothing to read.
        const disable = readOperatorDisable(loadAuthProfileStoreForRuntime(), entity.profileId);
        if (isOperatorDisableActive(disable, Date.now())) {
          return {
            disabled: true,
            by: "operator_disable",
            detail: disable?.until ? `until ${new Date(disable.until).toISOString()}` : "permanent",
          };
        }
        return { disabled: false };
      }
      case "provider": {
        // The SAME set route compile and run-primary admission consult (#488),
        // so "switched off" here is exactly what the router enforces.
        const off = readOperatorDisabledProviderIds();
        return off.has(normalizeProviderIdForAuth(entity.provider))
          ? { disabled: true, by: "provider_disabled", detail: "providers.db enabled=false" }
          : { disabled: false };
      }
      case "model": {
        // Every routing_unavailable row masks a drill, not just the operator's
        // ignore: an automatic flag (`model_not_found`, `not_in_catalog`) keeps
        // the model out of the compiled chain just as firmly, and outlives the
        // drill that wrote it.
        const reason = findRoutingFlagReason(entity);
        return reason
          ? { disabled: true, by: "model_unavailable", detail: reason }
          : { disabled: false };
      }
    }
  } catch {
    return null;
  }
}

/** A fault names a model as `modelId` plus an optional provider; the routing
 * store keys rows by the composed `provider/model`. Qualified faults match
 * exactly; a bare model id matches any provider's row for that model, because
 * that is the same set the operator named. */
function findRoutingFlagReason(entity: { modelId: string; provider?: string }): string | null {
  const wanted = entity.provider ? modelKey(entity.provider, entity.modelId).toLowerCase() : null;
  const bare = entity.modelId.trim().toLowerCase();
  for (const row of readUnavailableModels()) {
    const key = row.modelKey.trim().toLowerCase();
    const matches = wanted ? key === wanted : key === bare || key.endsWith(`/${bare}`);
    if (matches) {
      return row.reason;
    }
  }
  return null;
}

function entityLabel(entity: FaultEntity): string {
  switch (entity.kind) {
    case "provider":
      return `provider:${entity.provider}`;
    case "account":
      return `account:${entity.profileId}`;
    case "model":
      return `model:${entity.modelId}`;
  }
}

function requesterOf(client: GatewayClient | null): string {
  return (
    client?.connect?.device?.id ??
    client?.connect?.client?.id ??
    client?.connId ??
    "unknown-client"
  );
}

function parseEntity(raw: unknown): FaultEntity | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const value = raw as Record<string, unknown>;
  const str = (key: string) => (typeof value[key] === "string" ? value[key].trim() : "");
  switch (value.kind) {
    case "provider":
      return str("provider") ? { kind: "provider", provider: str("provider") } : null;
    case "account":
      return str("profileId")
        ? {
            kind: "account",
            profileId: str("profileId"),
            ...(str("provider") ? { provider: str("provider") } : {}),
          }
        : null;
    case "model":
      return str("modelId")
        ? {
            kind: "model",
            modelId: str("modelId"),
            ...(str("provider") ? { provider: str("provider") } : {}),
          }
        : null;
    default:
      return null;
  }
}

export const faultsHandlers: GatewayRequestHandlers = {
  "faults.set": async ({ params, client, respond }) => {
    ensureFaultRuntimeWired();
    const entity = parseEntity(params.entity);
    if (!entity) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          'faults.set needs an entity: {kind:"provider",provider} | {kind:"account",profileId} | {kind:"model",modelId}',
        ),
      );
      return;
    }
    const state = typeof params.state === "string" ? params.state.trim() : "";
    const reason = typeof params.reason === "string" ? params.reason.trim() : "";
    const ttlSeconds = typeof params.ttlSeconds === "number" ? params.ttlSeconds : undefined;
    const requestedBy = requesterOf(client);
    try {
      const record = setFault({ entity, state, reason, ttlSeconds, requestedBy });
      // A fault that cannot take effect is not an error -- a masked one still
      // applies if the disable is lifted inside its TTL, so refusing it would
      // break a legitimate arrangement -- but it must not be logged at the same
      // volume as one that will. The operator reading back a drill needs the
      // line that says this exercised nothing (#519).
      const effective = record.maskCheck.status === "clear";
      const line = {
        evt: "fault.set",
        fault: record.id,
        entity: entityLabel(entity),
        state: record.state,
        ttlMs: record.expiresAt - record.createdAt,
        reason: record.reason,
        by: requestedBy,
        mask: record.maskCheck.status,
        ...(record.maskCheck.status === "unknown" ? { maskWhy: record.maskCheck.why } : {}),
        ...(record.maskCheck.status === "masked"
          ? { maskedBy: record.maskCheck.by, maskedDetail: record.maskCheck.detail }
          : {}),
        ...(record.replaced ? { replaced: record.replaced } : {}),
      };
      if (effective) {
        log.info("fault set", line);
      } else {
        log.warn("fault set but it will exercise nothing", line);
      }
      respond(true, { fault: record }, undefined);
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, err instanceof Error ? err.message : String(err)),
      );
    }
  },

  "faults.clear": async ({ params, client, respond }) => {
    ensureFaultRuntimeWired();
    const id = typeof params.id === "string" ? params.id.trim() : "";
    const entity = parseEntity(params.entity);
    const all = params.all === true;
    if (!id && !entity && !all) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "faults.clear needs an id, an entity, or all:true"),
      );
      return;
    }
    const cleared = all ? clearAllFaults() : clearFault(id ? { id } : { entity: entity! });
    const by = requesterOf(client);
    for (const record of cleared) {
      log.info("fault cleared", {
        evt: "fault.cleared",
        fault: record.id,
        entity: entityLabel(record.entity),
        state: record.state,
        reason: record.reason,
        by,
      });
    }
    respond(true, { cleared }, undefined);
  },

  "faults.list": async ({ respond }) => {
    ensureFaultRuntimeWired();
    respond(true, { faults: listFaults(), recent: listRecentFaults(), now: Date.now() }, undefined);
  },
};
