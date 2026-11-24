// Runtime verbs for webhook registration.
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
// (other plugins, agent tools) call them directly via the runtime
// or in-process from `runtime/src/flowdown/ingress/webhook-registry.ts`.
//
// Failure-as-data: register returns {ok:false, error, reason} for
// recoverable issues (feature unavailable, invalid input). Only
// programmer errors throw.

import { normalizeLegacySecretRef } from "../../../canon/legacy-names.js";
import { listSubscriptions, unregisterSubscription } from "../../../flowdown/ingress/subscriptions.js";
import { listActiveWebhooks, registerWebhook, revokeWebhook } from "../../../flowdown/ingress/webhook-registry.js";
import { getPublicBaseUrl, getRuntimeCapabilities } from "../../../flowdown/runtime/capabilities.js";
// The unified-endpoint registry is runtime-owned (Plan 04); we read it via the
// plugin-sdk re-export (plugin -> runtime, the allowed direction). webhook.list
// surfaces it; the lifecycle RPCs manage it.
import { listEndpoints, revokeEndpoint, setEndpointEnabled } from "../../../infra/webhook-endpoints.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { getAllFlowTriggerSubscriptions } from "../flowTriggerRuntime.js";
import { registerRuntimeMethod } from "../runtime/registerRuntimeMethod.js";

export function registerWebhookVerbs(api: PlayerOnePluginApi): void {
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

  // --- Unified-registry lifecycle (Plan 04, slice 2.1) ---------------------
  // Manage `webhook_endpoints` rows (the runtime /hooks + agent/flow endpoints)
  // from the UI. setEnabled is the operator override that survives a config
  // reconcile (so disabling a config-declared hook sticks without editing
  // 1p.json). Revoke is for non-config rows; config rows should be
  // disabled, not revoked, since the reconcile re-adds them.

  registerRuntimeMethod(api, "webhook.setEnabled", async (params) => {
    const id = requiredString(params.id, "id");
    const enabled = params.enabled !== false;
    const changed = setEndpointEnabled(id, enabled);
    return { ok: true, id, enabled, changed };
  });

  registerRuntimeMethod(api, "webhook.endpoint.revoke", async (params) => {
    const id = requiredString(params.id, "id");
    const reason = params.reason === "run_terminated" ? "run_terminated" : "explicit";
    const revoked = revokeEndpoint(id, reason);
    return { ok: true, id, revoked };
  });

  // Consumer (non-flow subscription) revoke -- the UI previously had no wired
  // RPC for this (it threw "not wired"). Removes the subscription_registrations
  // row by id (section 10, gap 15).
  registerRuntimeMethod(api, "webhook.consumer.revoke", async (params) => {
    const id = requiredString(params.id, "id");
    const removed = unregisterSubscription(id);
    return { ok: true, id, removed };
  });

  // Unified list across the three webhook surfaces the ingress dispatches to:
  //   - webhook_registrations (one-shot per-run rows)
  //   - flow_trigger_state filtered by eventType="webhook.fired" (persistent
  //     flow triggers; lifecycle owned by flow.build)
  //   - subscription_registrations (non-flow callback / event-topic consumers)
  //
  // Each row carries `kind`, `url` (already-resolved against PLAYER_ONE_PUBLIC_URL),
  // and surface-specific metadata. UI uses this to render /manage/webhooks.
  registerRuntimeMethod(api, "webhook.list", async () => {
    const baseUrl = getPublicBaseUrl();
    // Encode the segment: a stored name is a decoded string, so a legacy row named
    // e.g. "my hook" would otherwise be advertised as a literally malformed URL
    // that no client can send as-is (#405). The runtime decodes on the way back in.
    const urlFor = (name: string) => {
      const segment = encodeURIComponent(name);
      return baseUrl ? `${baseUrl}/webhooks/${segment}` : `/webhooks/${segment}`;
    };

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
      .filter(
        (s) =>
          s.state === "active" &&
          s.type === "event" &&
          (s.declaration as { eventType?: unknown }).eventType === "webhook.fired",
      )
      .map((s) => {
        const decl = s.declaration;
        const filter = (decl.filter && typeof decl.filter === "object" ? decl.filter : {}) as Record<string, unknown>;
        const name =
          typeof filter.name === "string" ? filter.name : typeof decl.name === "string" ? decl.name : "(unnamed)";
        return {
          kind: "flow_trigger" as const,
          name,
          url: urlFor(name),
          flowName: s.flowName,
          flowPath: s.flowPath,
          workspaceId: s.workspaceId,
          subscriptionId: s.id,
          // Shown as this build reads it: an old-compiled declaration keeps its
          // old provider (`LEGACY_REF_PROVIDERS`), because the trigger id is
          // hashed over it.
          signingSecretRef:
            decl.signingSecretRef && typeof decl.signingSecretRef === "object"
              ? normalizeLegacySecretRef(decl.signingSecretRef)
              : null,
          signingHeader: typeof decl.signingHeader === "string" ? decl.signingHeader : null,
          signingAlgorithm: typeof decl.signingAlgorithm === "string" ? decl.signingAlgorithm : null,
          createdAt: s.registeredAt,
          lastFiredAt: s.lastFiredAt ?? null,
          fireCount: s.fireCount,
          signed: Boolean(decl.signingSecretRef),
          migrationRequired: typeof decl.signingSecretEnv === "string" && !decl.signingSecretRef,
          revocable: false, // owned by flow.build lifecycle; operator removes the flow to revoke
        };
      });

    const consumers = listSubscriptions({ eventType: "webhook.fired", enabledOnly: true }).map((row) => {
      const name =
        typeof (row.filter as { name?: unknown }).name === "string"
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

    // Unified registry view (Plan 04): every inbound endpoint as one trackable
    // row, including the runtime `/hooks` ones the legacy arrays above cannot see.
    // Populated by the config reconcile (runtime->plugin seam) + agent/flow
    // registration. The UI prefers this; the three arrays remain for back-compat.
    // A session's run-notice URL (`run-notice/mint.ts`) is that session's own credential, one use and short-lived:
    // it is not listed, so listing webhooks never hands one to anyone else.
    const endpoints = listEndpoints()
      .filter((e) => e.kind !== "session_notice")
      .map((e) => ({
        id: e.id,
        name: e.name,
        url: urlFor(e.name),
        kind: e.kind,
        target: e.target,
        source: e.source,
        owner: e.owner,
        creator: e.creator,
        auth: e.auth,
        enabled: e.enabled,
        fireCount: e.fireCount,
        lastFiredAt: e.lastFiredAt,
        lastError: e.lastError,
        createdAt: e.createdAt,
        expiresAt: e.expiresAt,
        // flow-build rows are owned by the flow lifecycle; the rest can be revoked.
        revocable: e.source !== "flow_build",
      }));

    // Carry the capability with the list. Without it a caller sees rows and no
    // hint that the subsystem serving them is switched off, which is exactly how
    // ticket 2408's reporter read "two endpoints, both On" as "both working".
    // The UI renders this as a banner; the `webhook` agent tool returns it verbatim
    // so an agent running `list` can tell the operator why nothing answers.
    const webhooks = getRuntimeCapabilities().webhooks;
    return {
      publicUrl: baseUrl,
      available: webhooks.available,
      unavailableReason: webhooks.reason ?? null,
      counts: {
        oneShot: oneShots.length,
        flowTrigger: flowTriggers.length,
        consumer: consumers.length,
        endpoint: endpoints.length,
      },
      oneShots,
      flowTriggers,
      consumers,
      endpoints,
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
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return undefined;
  }
  return v;
}

function optionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out = v.filter((s): s is string => typeof s === "string" && s.length > 0);
  return out.length > 0 ? out : undefined;
}
