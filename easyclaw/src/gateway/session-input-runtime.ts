import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  SessionInputRunAuthority,
} from "../agents/session-input/types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { ADMIN_SCOPE } from "./method-scopes.js";

type GatewaySessionInputDeliveryTarget = {
  deliver(
    params: DeliverSessionInputParams,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  deliverWithRunAuthority(
    params: DeliverSessionInputParams,
    runAuthority: SessionInputRunAuthority,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
};

function resolveGatewayBoundRunAuthority(
  params: DeliverSessionInputParams,
): SessionInputRunAuthority | undefined {
  if (params.input.kind !== "system" || params.input.type !== "connection-setup") {
    return undefined;
  }
  const connect = getPluginRuntimeGatewayRequestScope()?.client?.connect;
  const scopes = connect?.scopes;
  return connect?.role === "operator" && Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE)
    ? "owner"
    : undefined;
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
    async deliver(params) {
      const runAuthority = resolveGatewayBoundRunAuthority(params);
      return runAuthority
        ? await target.deliverWithRunAuthority(params, runAuthority)
        : await target.deliver(params);
    },
  };
}
