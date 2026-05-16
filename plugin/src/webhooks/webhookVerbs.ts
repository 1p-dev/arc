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
import { listActiveWebhooks, registerWebhook, revokeWebhook } from "./webhook.js";
import { getAllFlowTriggerSubscriptions } from "../flowTriggerRuntime.js";
import { listSubscriptions } from "./subscriptions.js";
import { getPublicBaseUrl } from "../runtime-v4/capabilities.js";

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

  // Unified list across the three webhook surfaces the ingress dispatches to:
  //   - webhook_registrations (one-shot per-run rows)
  //   - flow_trigger_state filtered by eventType="webhook.fired" (persistent
  //     flow triggers; lifecycle owned by flow.build)
  //   - subscription_registrations (non-flow callback / event-topic consumers)
  //
  // Each row carries `kind`, `url` (already-resolved against OPENCLAW_PUBLIC_URL),
  // and surface-specific metadata. UI uses this to render /manage/webhooks.
  registerRuntimeMethod(api, "webhook.list", async () => {
    const baseUrl = getPublicBaseUrl();
    const urlFor = (name: string) => baseUrl ? `${baseUrl}/webhooks/${name}` : `/webhooks/${name}`;

    const oneShots = listActiveWebhooks({ limit: 500 }).map((row) => ({
      kind: "one_shot" as const,
      name: row.name,
      url: urlFor(row.name),
      runId: row.runId,
      correlationId: row.correlationId,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      lastFiredAt: row.lastFiredAt,
      fireCount: row.fireCount,
      contentTypes: row.contentTypes,
      maxBytes: row.maxBytes,
      ipAllowlist: row.ipAllowlist,
      signed: false,
      revocable: true,
    }));

    const flowTriggers = (await getAllFlowTriggerSubscriptions())
      .filter((s) =>
        s.state === "active" &&
        s.type === "event" &&
        (s.declaration as { eventType?: unknown }).eventType === "webhook.fired",
      )
      .map((s) => {
        const decl = s.declaration as Record<string, unknown>;
        const filter = (decl.filter && typeof decl.filter === "object" ? decl.filter : {}) as Record<string, unknown>;
        const name = typeof filter.name === "string" ? filter.name
          : typeof decl.name === "string" ? decl.name : "(unnamed)";
        return {
          kind: "flow_trigger" as const,
          name,
          url: urlFor(name),
          flowName: s.flowName,
          flowPath: s.flowPath,
          workspaceId: s.workspaceId,
          subscriptionId: s.id,
          signingSecretEnv: typeof decl.signingSecretEnv === "string" ? decl.signingSecretEnv : null,
          signingHeader: typeof decl.signingHeader === "string" ? decl.signingHeader : null,
          signingAlgorithm: typeof decl.signingAlgorithm === "string" ? decl.signingAlgorithm : null,
          createdAt: s.registeredAt,
          lastFiredAt: s.lastFiredAt ?? null,
          fireCount: s.fireCount,
          signed: typeof decl.signingSecretEnv === "string",
          revocable: false, // owned by flow.build lifecycle; operator removes the flow to revoke
        };
      });

    const consumers = listSubscriptions({ eventType: "webhook.fired", enabledOnly: true })
      .map((row) => {
        const name = typeof (row.filter as { name?: unknown }).name === "string"
          ? (row.filter as { name: string }).name
          : "(unnamed)";
        return {
          kind: "consumer" as const,
          name,
          url: urlFor(name),
          subscriptionId: row.id,
          consumer: row.consumer,
          ownerTag: row.ownerTag,
          createdAt: row.createdAt,
          lastFiredAt: row.lastFiredAt,
          fireCount: row.fireCount,
          signed: false,
          revocable: true,
        };
      });

    return {
      publicUrl: baseUrl,
      counts: { oneShot: oneShots.length, flowTrigger: flowTriggers.length, consumer: consumers.length },
      oneShots,
      flowTriggers,
      consumers,
    };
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
