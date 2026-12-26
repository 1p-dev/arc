// Gateway-native webhook verbs (Plan 04, slice 2.3). webhook.create mints a
// persistent agent/operator-created inbound endpoint in the unified registry.
// It lives here (not as a plugin verb) because the abuse guard needs cfg +
// resolveDeliveryTarget, which are gateway-internal. The lifecycle verbs
// (webhook.list / setEnabled / endpoint.revoke / consumer.revoke) are
// registered by the flip over the same registry; see
// gateway/player-one-registrations/webhooks/webhookVerbs.ts.

import { loadConfig } from "../../config/config.js";
import type { WebhookAuth } from "../../infra/webhook-endpoints.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { createWebhookEndpoint, type WebhookCreateKind } from "../webhook-create.js";
import { isInternalGatewayRuntimeCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out = v.filter((s): s is string => typeof s === "string" && s.length > 0);
  return out.length > 0 ? out : undefined;
}

function asAuth(v: unknown): WebhookAuth | undefined {
  if (!v || typeof v !== "object") {
    return undefined;
  }
  const mode = (v as { mode?: unknown }).mode;
  if (mode !== "path" && mode !== "bearer" && mode !== "hmac") {
    return undefined;
  }
  return v as WebhookAuth;
}

export const webhookHandlers: GatewayRequestHandlers = {
  "webhook.create": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "webhook.create requires an owner connection or internal runtime caller",
        ),
      );
      return;
    }
    const p = params ?? {};
    const kind = p.kind;
    if (kind !== "notify" && kind !== "agent_turn") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, 'webhook.create requires kind "notify" or "agent_turn"'),
      );
      return;
    }
    if (typeof p.target !== "object" || p.target === null || Array.isArray(p.target)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "webhook.create requires a target object"));
      return;
    }
    // Domain outcomes (capability gate, abuse guard, name collision) are returned
    // as failure-as-data so the caller can surface result.reason -- only malformed
    // params use the error envelope above.
    const result = await createWebhookEndpoint(
      {
        name: typeof p.name === "string" ? p.name : undefined,
        kind: kind as WebhookCreateKind,
        target: p.target as Record<string, unknown>,
        auth: asAuth(p.auth),
        creator: typeof p.creator === "string" ? p.creator : undefined,
        expiresMs: typeof p.expiresMs === "number" && Number.isFinite(p.expiresMs) ? p.expiresMs : undefined,
        ipAllowlist: asStringArray(p.ipAllowlist),
        contentTypes: asStringArray(p.contentTypes),
        maxBytes: typeof p.maxBytes === "number" && Number.isFinite(p.maxBytes) ? p.maxBytes : undefined,
      },
      {
        cfg: loadConfig(),
        agentId: typeof p.agentId === "string" ? p.agentId : undefined,
        sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : undefined,
      },
    );
    respond(true, result, undefined);
  },
};
