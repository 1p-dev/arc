import { readOperatorDisable } from "../../agents/auth-profiles/operator-disable.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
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
  registerFaultAvailabilityProbe((entity) => {
    // Only accounts have a durable operator disable today (PLAN 3.6:
    // provider-level disable is unruled). Returning null keeps the mask
    // check honestly "unknown" for the other kinds instead of claiming
    // "clear" when nothing was checked.
    if (entity.kind !== "account") {
      return null;
    }
    try {
      const disable = readOperatorDisable(loadAuthProfileStoreForRuntime(), entity.profileId);
      if (isOperatorDisableActive(disable, Date.now())) {
        return {
          disabled: true,
          by: "operator_disable",
          detail: disable?.until ? `until ${new Date(disable.until).toISOString()}` : "permanent",
        };
      }
      return { disabled: false };
    } catch {
      return null;
    }
  });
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
      log.info("fault set", {
        evt: "fault.set",
        fault: record.id,
        entity: entityLabel(entity),
        state: record.state,
        ttlMs: record.expiresAt - record.createdAt,
        reason: record.reason,
        by: requestedBy,
        mask: record.maskCheck.status,
        ...(record.replaced ? { replaced: record.replaced } : {}),
      });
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
