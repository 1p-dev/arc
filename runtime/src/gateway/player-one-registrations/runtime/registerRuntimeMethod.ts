// Dual-register a v4 runtime method on BOTH the WebSocket gateway
// (for SDK / CLI / test-harness callers) AND the artifact-facing
// local HTTP bridge (for in-process artifact spawned by
// artifact-runner).
//
// The two surfaces have different shapes:
//
//   - api.registerGatewayMethod expects ({params, respond}) =>
//     respond(ok, payload).
//   - The local bridge expects (params) => Promise<unknown> that
//     either resolves with the payload or rejects with an Error.
//
// Centralising the wrap means each verb module declares one
// primitive handler and gets both wirings for free. Without this,
// v4 verbs were silently unreachable from artifacts (404 "unknown
// runtime method") even though they worked over the WebSocket
// runtime from the SDK.

import { validateFlowRuntimeGrant } from "../../../flowdown/runtime/grants.js";
import { registerFlowRuntimeLocalBridgeHandlers } from "../../../flowdown/runtime/local-bridge.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { isInternalGatewayRuntimeCaller, isOwnerOperatorCaller } from "../../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../server-methods/types.js";

export type PrimitiveHandler = (params: Record<string, unknown>) => Promise<unknown>;

const OWNER_UI_RUNTIME_READ_METHODS = new Set(["flow.runtime.asks.list"]);

export function registerRuntimeMethod(api: PlayerOnePluginApi, method: string, handler: PrimitiveHandler): void {
  // Runtime side (WebSocket / SDK / tests).
  api.registerGatewayMethod(method, async ({ params, respond, client }: any) => {
    try {
      // Only the local bridge or a verified runtime capability grant proves a call came from the run it names
      // (`__grantValidated`); a gateway caller states it for nothing.
      const { __grantValidated: _bridgeOnly, ...gatewayParams } = (params ?? {}) as Record<string, unknown>;
      const grantId =
        typeof gatewayParams.capabilityGrant === "string" && gatewayParams.capabilityGrant.trim()
          ? gatewayParams.capabilityGrant.trim()
          : null;
      if (grantId) {
        const result = validateFlowRuntimeGrant({ grantId, method, payload: gatewayParams });
        if (!result.ok) {
          throw new Error(result.message);
        }
        gatewayParams.__grantValidated = true;
      } else if (client) {
        if (method.startsWith("flow.runtime.") && !OWNER_UI_RUNTIME_READ_METHODS.has(method)) {
          throw new Error(`${method} requires a valid runtime capabilityGrant`);
        }
        const gatewayClient = client as GatewayClient | null | undefined;
        const allowed = method.startsWith("flow.runtime.")
          ? isOwnerOperatorCaller(gatewayClient)
          : isOwnerOperatorCaller(gatewayClient) || isInternalGatewayRuntimeCaller(gatewayClient);
        if (!allowed) {
          throw new Error(`${method} requires an owner connection`);
        }
      }
      const payload = await handler(gatewayParams);
      // The handlers in v4 sometimes return an {error, message}
      // envelope to signal a controlled-failure outcome (e.g.
      // run_not_found). Surface those as respond(false, ...) so the
      // runtime-side caller sees an error rather than a success
      // wrapping the error envelope.
      if (isErrorEnvelope(payload)) {
        respond(false, payload);
        return;
      }
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  });

  // Local-bridge side (artifact HTTP).
  registerFlowRuntimeLocalBridgeHandlers(new Map([[method, handler]]));
}

function isErrorEnvelope(value: unknown): value is { error: string; message: string } {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { error?: unknown }).error === "string" &&
    typeof (value as { message?: unknown }).message === "string" &&
    !("correlationId" in value)
  );
}
