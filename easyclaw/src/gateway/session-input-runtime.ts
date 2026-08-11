import {
  requestsSessionModelOverride,
  type CancelSessionInputParams,
  type CancelSessionInputResult,
  type DeliverSessionInputParams,
  type DeliverSessionInputResult,
  type EnsureSessionInputTargetParams,
  type EnsureSessionInputTargetResult,
  type SessionInputDeliveryStatusParams,
  type SessionInputDeliveryStatusResult,
  type SessionInputRunAuthority,
} from "../agents/session-input/types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { ADMIN_SCOPE } from "./method-scopes.js";

type GatewaySessionInputDeliveryTarget = {
  ensureTarget(
    params: EnsureSessionInputTargetParams,
  ): EnsureSessionInputTargetResult | Promise<EnsureSessionInputTargetResult>;
  cancel(
    params: CancelSessionInputParams,
  ): CancelSessionInputResult | Promise<CancelSessionInputResult>;
  deliveryStatus(
    params: SessionInputDeliveryStatusParams,
  ): SessionInputDeliveryStatusResult | Promise<SessionInputDeliveryStatusResult>;
  deliver(
    params: DeliverSessionInputParams,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  deliverWithRunAuthority(
    params: DeliverSessionInputParams,
    runAuthority: SessionInputRunAuthority,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  deliverWithModelOverrideAuthorization(
    params: DeliverSessionInputParams,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
};

function isCurrentRequestAdminOperator(): boolean {
  const connect = getPluginRuntimeGatewayRequestScope()?.client?.connect;
  const scopes = connect?.scopes;
  return connect?.role === "operator" && Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

function canCurrentRequestOverrideModel(): boolean {
  const client = getPluginRuntimeGatewayRequestScope()?.client;
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE) || client?.internal?.allowModelOverride === true;
}

function resolveGatewayBoundRunAuthority(
  params: DeliverSessionInputParams,
): SessionInputRunAuthority | undefined {
  if (params.input.kind !== "system" || params.input.type !== "connection-setup") {
    return undefined;
  }
  return isCurrentRequestAdminOperator() ? "owner" : undefined;
}

/**
 * Binds the public plugin runtime to the durable queue. Authority remains
 * outside caller parameters and is admitted only from the authenticated
 * gateway request that is currently enqueueing a connection setup turn.
 */
export function createGatewayBoundSessionInputRuntime(
  target: GatewaySessionInputDeliveryTarget,
): PluginRuntime["sessionInput"] {
  return {
    async ensureTarget(params) {
      if (!isCurrentRequestAdminOperator()) {
        throw new Error("session input target creation is not authorized for this caller.");
      }
      return await target.ensureTarget(params);
    },
    async cancel(params) {
      return await target.cancel(params);
    },
    async deliveryStatus(params) {
      return await target.deliveryStatus(params);
    },
    async deliver(params) {
      const runAuthority = resolveGatewayBoundRunAuthority(params);
      if (runAuthority) {
        return await target.deliverWithRunAuthority(params, runAuthority);
      }
      if (requestsSessionModelOverride(params.input)) {
        if (!canCurrentRequestOverrideModel()) {
          throw new Error("provider/model overrides are not authorized for this caller.");
        }
        return await target.deliverWithModelOverrideAuthorization(params);
      }
      return await target.deliver(params);
    },
  };
}
