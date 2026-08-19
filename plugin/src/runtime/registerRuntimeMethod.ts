// Dual-register a v4 runtime method on BOTH the WebSocket gateway
// (for SDK / CLI / test-harness callers) AND the artifact-facing
// local HTTP bridge (for in-process artifact spawned by
// flowArtifactRunner).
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

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerFlowRuntimeLocalBridgeHandlers } from "../flowRuntimeLocalBridge.js";

export type PrimitiveHandler = (params: Record<string, unknown>) => Promise<unknown>;

export function registerRuntimeMethod(
  api: OpenClawPluginApi,
  method: string,
  handler: PrimitiveHandler,
  opts?: {
    // Set for the six verb names the v3 flowRuntimeGateway also registers
    // (log, updateStatus, setProgress, emitEvent, saveResult, heartbeat).
    // The gateway registry is first-wins (easyclaw/src/plugins/registry.ts,
    // registerGatewayMethod), so a v4 copy of a v3 name could never serve
    // there — it only produced the per-boot "already registered" warns
    // (#466). The bridge map is last-wins, so artifacts DO run these v4
    // handlers; that split is tracked in #475 and deliberately unchanged.
    skipGateway?: boolean;
  },
): void {
  if (opts?.skipGateway) {
    registerFlowRuntimeLocalBridgeHandlers(new Map([[method, handler]]));
    return;
  }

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
