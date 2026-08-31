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
// gateway from the SDK.

import type { OpenClawPluginApi } from "../../../plugins/types.js";
import { registerFlowRuntimeLocalBridgeHandlers } from "../../../flowdown/runtime/local-bridge.js";

export type PrimitiveHandler = (params: Record<string, unknown>) => Promise<unknown>;

export function registerRuntimeMethod(
  api: OpenClawPluginApi,
  method: string,
  handler: PrimitiveHandler,
): void {
  // Gateway side (WebSocket / SDK / tests).
  api.registerGatewayMethod(method, async ({ params, respond }: any) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      // The handlers in v4 sometimes return an {error, message}
      // envelope to signal a controlled-failure outcome (e.g.
      // run_not_found). Surface those as respond(false, ...) so the
      // gateway-side caller sees an error rather than a success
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
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof (value as { error?: unknown }).error === "string"
    && typeof (value as { message?: unknown }).message === "string"
    && !("correlationId" in (value as object));
}
