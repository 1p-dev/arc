// Gateway verbs for webhook registration.
//
// Surfaces:
//   webhook.register({runId, correlationId, expiryMs, ...})
//     → {ok:true, name, url, correlationId, expiresAt}
//     → {ok:false, error, reason} when capabilities or input fails
//   webhook.revoke({name})
//     → {ok:true, revoked:boolean}
//
// Both go through registerRuntimeMethod so they're reachable from the
// SDK over WebSocket AND from the in-process artifact bridge.
//
// Naming is feature-namespaced (`webhook.*`), not flow-namespaced —
// the underlying registry isn't flow-specific. Flow consumers reach
// these via `rt.webhook.*` in the runtime SDK; non-flow consumers
// (other plugins, agent tools) call them directly via the gateway
// or in-process from `plugin/src/webhooks/webhook.ts`.
//
// Failure-as-data: register returns {ok:false, error, reason} for
// recoverable issues (feature unavailable, invalid input). Only
// programmer errors throw.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerRuntimeMethod } from "../runtime-v4/registerRuntimeMethod.js";
import { registerWebhook, revokeWebhook } from "./webhook.js";

export function registerWebhookVerbs(api: OpenClawPluginApi): void {
  registerRuntimeMethod(api, "webhook.register", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const correlationId = requiredString(params.correlationId, "correlationId");
    const expiryMs = requiredNumber(params.expiryMs, "expiryMs");
    const result = registerWebhook({
      runId,
      correlationId,
      expiryMs,
      contentTypes: optionalStringArray(params.contentTypes),
      maxBytes: optionalNumber(params.maxBytes),
      ipAllowlist: optionalStringArray(params.ipAllowlist),
    });
    return result;
  });

  registerRuntimeMethod(api, "webhook.revoke", async (params) => {
    const name = requiredString(params.name, "name");
    const reason = typeof params.reason === "string" ? params.reason : "explicit";
    const ok = ["explicit", "run_terminated"].includes(reason)
      ? revokeWebhook(name, reason as "explicit" | "run_terminated")
      : revokeWebhook(name, "explicit");
    return { ok: true, revoked: ok };
  });
}

function requiredString(v: unknown, name: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`${name} is required (string)`);
  }
  return v;
}

function requiredNumber(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`${name} is required (number)`);
  }
  return v;
}

function optionalNumber(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return v;
}

function optionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((s): s is string => typeof s === "string" && s.length > 0);
  return out.length > 0 ? out : undefined;
}
