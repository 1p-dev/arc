// HTTP ingress for the Flowdown webhook surfaces.
//
// Mounts ONE core route at `/webhooks/` (prefix match). The handler pulls the
// path segment and tries three owners in turn:
//   1. a live one-shot registration in webhook_registrations: content-type
//      guard, IP allowlist, bounded body read, then a `webhook.fired` event on
//      the v4 bus so the matching open wait resumes;
//   2. a persistent flow trigger subscription (HMAC when the flow declares it);
//   3. generic consumer subscriptions in subscription_registrations (the phone
//      lines, the A2A reply poke): bounded body read, replay protection, then
//      each row's consumer.
// All branches share operator-configurable fixed-window rate limits (per client
// IP, and per endpoint name for unverified traffic), per-IP/per-endpoint/global
// in-flight concurrency caps, and pre-auth body read timeouts
// (`webhook-ingress-guards.ts`). The runtime's /hooks registry answers on the
// same prefix first for the names it owns (`gateway/server-http.ts`).
//
// Capability gate: if PLAYER_ONE_PUBLIC_URL is unset, the route is still
// mounted (so misdirected callbacks get a clear 404 rather than going
// to a different service), but registration is blocked elsewhere so
// no rows ever exist to match.
//
// Simple HMAC verification is runtime-owned and resolves a native vault
// reference through an integration grant. Provider-specific signing schemes
// need a trusted verifier; secret material never enters the artifact.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PlayerOneConfig } from "../../../config/config.js";
import { flowWebhookPrincipalOf, flowWebhookProjectId } from "../../../flowdown/ingress/flow-webhook-facts.js";
import { fireConsumer } from "../../../flowdown/ingress/subscription-consumers.js";
import { listSubscriptions, recordSubscriptionFire } from "../../../flowdown/ingress/subscriptions.js";
import type { SubscriptionRow } from "../../../flowdown/ingress/subscriptions.js";
import {
  lookupActiveWebhook,
  recordWebhookDelivery,
  revokeWebhook,
} from "../../../flowdown/ingress/webhook-registry.js";
import type { WebhookRow } from "../../../flowdown/ingress/webhook-registry.js";
import {
  genericWebhookSubscriptionCanDispatch,
  webhookSigningVaultRef,
} from "../../../flowdown/ingress/webhook-scope.js";
import { getAllFlowTriggerSubscriptions } from "../../../flowdown/list.js";
import { publishEvent } from "../../../flowdown/runtime/event-bus.js";
import { fireCompiledTrigger } from "../../../flowdown/runtime/trigger-fire.js";
import type { FlowTriggerSubscription } from "../../../flowdown/store/trigger-registry.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { isIpInCidr, normalizeIpAddress } from "../../../shared/net/ip.js";
import { getVaultService } from "../../../vault/runtime.js";
import type { VaultRef } from "../../../vault/types.js";
import { resolveRequestClientIpOrDirectLoopback } from "../../net.js";
import {
  createWebhookIngressGuardController,
  DEFAULT_WEBHOOK_INGRESS_LIMITS,
  resolveConsumerReplayKey,
  resolveWebhookIngressLimits,
  type WebhookIngressGuardController,
  type WebhookIngressLimits,
} from "./webhook-ingress-guards.js";

const ROUTE_PREFIX = "/webhooks/";
const defaultGuards = createWebhookIngressGuardController();

export function resetWebhookIngressGuardsForTests(): void {
  defaultGuards.reset();
}

export type WebhookIngressDependencies = {
  now?: () => number;
  guards?: WebhookIngressGuardController;
  env?: NodeJS.ProcessEnv;
  lookupWebhook?: typeof lookupActiveWebhook;
  revokeOneShot?: typeof revokeWebhook;
  recordOneShotDelivery?: typeof recordWebhookDelivery;
  publishOneShotEvent?: typeof publishEvent;
  triggerDeps?: FlowTriggerIngressDependencies;
  listConsumerSubscriptions?: typeof listSubscriptions;
  dispatchConsumer?: typeof fireConsumer;
  recordConsumerFire?: typeof recordSubscriptionFire;
};

export function registerWebhookIngressRoute(api: PlayerOnePluginApi): void {
  // `auth: "plugin"` = runtime lets the request through unauthenticated;
  // we verify ourselves (path-is-secret for one-shot, HMAC for named).
  // `match: "prefix"` = one route handles every name; we slice off the
  // prefix to get the registration key.
  const ok = (
    api as unknown as {
      registerHttpRoute?: (opts: {
        path: string;
        auth: "plugin" | "gateway";
        match?: "exact" | "prefix";
        replaceExisting?: boolean;
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean> | boolean;
      }) => void;
    }
  ).registerHttpRoute;

  if (typeof ok !== "function") {
    api.logger?.warn?.(
      "[runtime webhook] api.registerHttpRoute is not available; " +
        "webhook ingress will not function. Check the gateway plugin SDK version.",
    );
    return;
  }

  ok({
    path: ROUTE_PREFIX,
    auth: "plugin",
    match: "prefix",
    replaceExisting: true,
    handler: async (req, res) => handleWebhookIngress(api, req, res),
  });

  api.logger?.info?.(`[runtime webhook] ingress mounted at ${ROUTE_PREFIX}`);
}

export async function handleWebhookIngress(
  api: PlayerOnePluginApi,
  req: IncomingMessage,
  res: ServerResponse,
  dependencies: WebhookIngressDependencies = {},
): Promise<boolean> {
  const nowMs = (dependencies.now ?? Date.now)();
  const guards = dependencies.guards ?? defaultGuards;
  const limits = resolveWebhookIngressLimits(api.config, dependencies.env);
  const sourceIp = clientIp(req, api.config);
  const name = extractName(req.url);

  const ipRate = guards.checkIpRateLimit(sourceIp, limits, nowMs);
  if (!ipRate.ok) {
    res.setHeader("Retry-After", String(ipRate.retryAfterSec));
    sendJson(res, 429, {
      ok: false,
      error: "rate_limited",
      scope: ipRate.scope,
      ...(name ? { name } : {}),
    });
    return true;
  }

  // Method gate — webhooks are POST. Plus a 200 OK on GET so a
  // browser pasting the URL gets a clear "alive but wrong method"
  // response rather than 405 with no detail.
  if (req.method === "GET") {
    sendJson(res, 200, { ok: true, hint: "webhook endpoint; POST only" });
    return true;
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST, GET");
    res.end("Method Not Allowed");
    return true;
  }

  if (!name) {
    sendJson(res, 404, { ok: false, error: "no_webhook_name" });
    return true;
  }

  const slot = guards.tryAcquireInFlight(sourceIp, name, limits);
  if (!slot.ok) {
    res.setHeader("Retry-After", "1");
    sendJson(res, 429, {
      ok: false,
      error: "too_many_in_flight",
      scope: slot.scope,
      name,
    });
    return true;
  }

  try {
    const row = (dependencies.lookupWebhook ?? lookupActiveWebhook)(name);
    if (!row) {
      // No one-shot row; second branch — is there a persistent flow trigger
      // subscription configured for this name? Persistent triggers are
      // operator-managed via FLOW.md `## Trigger`; the compiler emits them
      // into flow_trigger_state and the v3 trigger lifecycle owns the row.
      // The ingress just looks them up and fires.
      const triggerHandled = await tryFireTriggerSubscription(api, name, req, res, {
        ...dependencies.triggerDeps,
        guards,
        limits,
        nowMs,
      });
      if (triggerHandled) {
        return true;
      }
      // Third branch — generic (non-flow) consumer subscriptions in
      // subscription_registrations. Lets other plugins/agent tools/
      // subsystems register their own webhook handlers without the flow
      // build lifecycle. Same lookup mechanics; different fire path.
      const consumerHandled = await tryFireConsumerSubscriptions(api, name, req, res, {
        guards,
        limits,
        nowMs,
        sourceIp,
        listConsumerSubscriptions: dependencies.listConsumerSubscriptions,
        dispatchConsumer: dependencies.dispatchConsumer,
        recordConsumerFire: dependencies.recordConsumerFire,
      });
      if (consumerHandled) {
        return true;
      }
      const endpointRate = guards.checkEndpointRateLimit(name, limits, nowMs);
      if (!endpointRate.ok) {
        res.setHeader("Retry-After", String(endpointRate.retryAfterSec));
        sendJson(res, 429, { ok: false, error: "rate_limited", scope: endpointRate.scope, name });
        return true;
      }
      sendJson(res, 404, { ok: false, error: "unknown_or_expired", name });
      return true;
    }

    if (row.contentTypes.length > 0) {
      const ct = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!row.contentTypes.map((c) => c.toLowerCase()).includes(ct)) {
        sendJson(res, 415, { ok: false, error: "unsupported_content_type", got: ct });
        return true;
      }
    }

    if (row.ipAllowlist) {
      if (!isInAllowlist(sourceIp, row.ipAllowlist)) {
        sendJson(res, 403, { ok: false, error: "source_ip_not_allowed" });
        return true;
      }
    } else {
      const endpointRate = guards.checkEndpointRateLimit(name, limits, nowMs);
      if (!endpointRate.ok) {
        res.setHeader("Retry-After", String(endpointRate.retryAfterSec));
        sendJson(res, 429, { ok: false, error: "rate_limited", scope: endpointRate.scope, name });
        return true;
      }
    }

    let body: Buffer;
    try {
      body = await readBodyWithLimit(req, row.maxBytes, limits.bodyReadTimeoutMs);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code === "BODY_TOO_LARGE") {
        sendJson(res, 413, { ok: false, error: "body_too_large", maxBytes: row.maxBytes });
      } else if (e.code === "BODY_TIMEOUT") {
        sendJson(res, 408, { ok: false, error: "body_read_timeout" });
      } else {
        sendJson(res, 400, { ok: false, error: "body_read_failed", reason: e.message });
      }
      return true;
    }

    await deliverFiredEvent(api, row, req, body, sourceIp, dependencies.publishOneShotEvent);

    // One-shot: revoke immediately so a duplicate POST gets a clean 404.
    if (row.oneShot === 1) {
      (dependencies.revokeOneShot ?? revokeWebhook)(row.name, "one_shot_fired");
    }
    (dependencies.recordOneShotDelivery ?? recordWebhookDelivery)(row.name);

    sendJson(res, 200, { ok: true, name: row.name });
    return true;
  } finally {
    slot.release();
  }
}

async function deliverFiredEvent(
  api: PlayerOnePluginApi,
  row: WebhookRow,
  req: IncomingMessage,
  body: Buffer,
  sourceIp: string,
  publish: typeof publishEvent = publishEvent,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") {
      headers[k] = v;
    } else if (Array.isArray(v)) {
      headers[k] = v.join(", ");
    }
  }

  // Try to parse JSON bodies for the artifact's convenience; otherwise
  // hand back the raw string. Provider verification (e.g. Stripe needs
  // the EXACT raw bytes) reads `bodyRaw`.
  let bodyParsed: unknown = null;
  const contentType = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const bodyText = body.toString("utf8");
  if (contentType === "application/json") {
    try {
      bodyParsed = JSON.parse(bodyText);
    } catch {
      // Not valid JSON despite the header — leave bodyParsed null,
      // artifact reads bodyRaw / bodyText.
    }
  }

  try {
    publish({
      type: "webhook.fired",
      source: "webhook:external",
      correlationId: row.correlationId,
      payload: {
        name: row.name,
        runId: row.runId,
        method: req.method ?? "POST",
        path: url.pathname,
        queryString: url.search,
        headers,
        bodyRaw: bodyText,
        bodyParsed,
        sourceIp,
        receivedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    api.logger?.warn?.(`[runtime webhook] publishEvent failed for ${row.name}: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Persistent webhook triggers — the second branch.
//
// The operator's FLOW.md says "Run when a GitHub push arrives at this
// URL". The compiler emits a triggerSubscription with shape:
//   {
//     type: "event",
//     eventType: "webhook.fired",
//     name: "github-push",                   // path segment after /webhooks/
//     filter: { name: "github-push" },       // matches by name
//     signingSecretRef: { source: "vault", provider: "player-one", id: "..." },
//     signingHeader: "x-hub-signature-256",        // verify HMAC against header
//     signingAlgorithm: "sha256",                  // sha256 default
//   }
// The v3 trigger lifecycle owns the row (registered on flow.build,
// removed on next build / flow delete). Fires via fireCompiledTrigger.

type FlowTriggerIngressDependencies = {
  getSubscriptions?: typeof getAllFlowTriggerSubscriptions;
  fireTrigger?: typeof fireCompiledTrigger;
  verifyHmac?: typeof verifyHmacIfConfigured;
  guards?: WebhookIngressGuardController;
  limits?: WebhookIngressLimits;
  nowMs?: number;
};

export async function tryFireTriggerSubscription(
  api: PlayerOnePluginApi,
  name: string,
  req: IncomingMessage,
  res: ServerResponse,
  dependencies: FlowTriggerIngressDependencies = {},
): Promise<boolean> {
  let subscriptions: FlowTriggerSubscription[];
  try {
    const listed = await (dependencies.getSubscriptions ?? getAllFlowTriggerSubscriptions)();
    subscriptions = listed.filter(
      (subscription) => subscription.state === "active" && genericWebhookSubscriptionCanDispatch(subscription, name),
    );
  } catch (err) {
    api.logger?.warn?.(`[runtime webhook] trigger subscription lookup failed: ${(err as Error).message}`);
    return false;
  }
  if (subscriptions.length === 0) {
    return false;
  }

  // Read the body now (each subscription may set a different maxBytes
  // but for trigger-mode we honour the smallest configured cap; default
  // is 1MB if none specified). Read once, then verify per subscription.
  const maxBytes = subscriptions
    .map((s) => positiveInt(s.declaration.maxBytes, 1_000_000))
    .reduce((a, b) => Math.min(a, b), 1_000_000);
  const bodyReadTimeoutMs = dependencies.limits?.bodyReadTimeoutMs ?? DEFAULT_WEBHOOK_INGRESS_LIMITS.bodyReadTimeoutMs;
  let body: Buffer;
  try {
    body = await readBodyWithLimit(req, maxBytes, bodyReadTimeoutMs);
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "BODY_TOO_LARGE") {
      sendJson(res, 413, { ok: false, error: "body_too_large", maxBytes });
    } else if (e.code === "BODY_TIMEOUT") {
      sendJson(res, 408, { ok: false, error: "body_read_timeout" });
    } else {
      sendJson(res, 400, { ok: false, error: "body_read_failed" });
    }
    return true;
  }

  const headers = collectHeaders(req);
  const sourceIp = clientIp(req, api.config);

  // For each matching subscription: HMAC-verify if configured, then fire.
  // Verified deliveries bypass the per-endpoint rate bucket so unsigned floods
  // cannot lock out signed traffic; unsigned or failed-verification requests
  // still count against the per-endpoint bucket.
  let firedCount = 0;
  let firstAuthFailure: { reason: string; subscriptionId: string } | null = null;
  let endpointRateBlocked: { retryAfterSec: number; scope: "endpoint" } | null = null;
  let unverifiedEndpointRate: { ok: true } | { ok: false; retryAfterSec: number; scope: "endpoint" } | null = null;
  const checkUnverifiedEndpointLimit = () => {
    if (unverifiedEndpointRate) {
      return unverifiedEndpointRate;
    }
    if (dependencies.guards && dependencies.limits) {
      unverifiedEndpointRate = dependencies.guards.checkEndpointRateLimit(
        name,
        dependencies.limits,
        dependencies.nowMs,
      );
    } else {
      unverifiedEndpointRate = { ok: true };
    }
    return unverifiedEndpointRate;
  };

  for (const sub of subscriptions) {
    const hasSigningConfig = Boolean(webhookSigningVaultRef(sub.declaration?.signingSecretRef));
    const verify = dependencies.verifyHmac
      ? await dependencies.verifyHmac(sub, body, headers)
      : await verifyHmacIfConfigured(sub, body, headers, resolveWebhookSigningSecret, api.logger);
    if (!verify.ok) {
      if (!firstAuthFailure) {
        firstAuthFailure = { reason: verify.reason, subscriptionId: sub.id };
      }
      continue;
    }
    if (!hasSigningConfig) {
      const rate = checkUnverifiedEndpointLimit();
      if (!rate.ok) {
        endpointRateBlocked = rate;
        continue;
      }
    }
    const outcome = await (dependencies.fireTrigger ?? fireCompiledTrigger)(sub, {
      reason: "webhook_received",
      payload: {
        webhook: {
          name,
          headers,
          bodyRaw: body.toString("utf8"),
          bodyParsed: tryParseJson(headers["content-type"], body),
          sourceIp,
          receivedAt: new Date().toISOString(),
        },
      },
      trigger: { kind: "webhook", name },
    });
    if (outcome.ok) {
      firedCount += 1;
      api.logger?.info?.(
        `[flowdown] natural_ingress reason=webhook_received webhook=${encodeURIComponent(name)} subscription=${encodeURIComponent(sub.id)} run=${encodeURIComponent(outcome.runId ?? "?")}`,
      );
    } else {
      api.logger?.warn?.(`[runtime webhook] fire failed for ${sub.flowName}: ${outcome.error}`);
    }
  }

  if (firedCount === 0 && firstAuthFailure) {
    const rate = checkUnverifiedEndpointLimit();
    if (!rate.ok) {
      res.setHeader("Retry-After", String(rate.retryAfterSec));
      sendJson(res, 429, { ok: false, error: "rate_limited", scope: rate.scope, name });
      return true;
    }
    sendJson(res, 401, { ok: false, error: "signature_invalid", reason: firstAuthFailure.reason });
    return true;
  }
  if (firedCount === 0 && endpointRateBlocked) {
    res.setHeader("Retry-After", String(endpointRateBlocked.retryAfterSec));
    sendJson(res, 429, { ok: false, error: "rate_limited", scope: endpointRateBlocked.scope, name });
    return true;
  }
  if (firedCount === 0) {
    sendJson(res, 500, { ok: false, error: "all_fires_failed", name });
    return true;
  }
  sendJson(res, 200, { ok: true, name, fired: firedCount });
  return true;
}

type ResolveWebhookSigningSecret = (subscription: FlowTriggerSubscription, ref: VaultRef) => Promise<Buffer>;

async function resolveWebhookSigningSecret(sub: FlowTriggerSubscription, ref: VaultRef): Promise<Buffer> {
  const projectId = flowWebhookProjectId(sub.workspaceId);
  if (!projectId) {
    throw new Error("webhook_project_required");
  }
  // A trigger with no usable name has no principal: it is never matched at
  // `/webhooks/<name>` either, so nothing can be granted to it.
  const principalId = flowWebhookPrincipalOf(sub);
  if (!principalId) {
    throw new Error("webhook_principal_unnamed");
  }
  const service = await getVaultService();
  return await service.resolveForIntegration(
    {
      principalType: "integration",
      principalId,
      projectId,
      consumer: principalId,
      purpose: "verify inbound webhook HMAC",
    },
    ref.id,
  );
}

export async function verifyHmacIfConfigured(
  sub: FlowTriggerSubscription,
  body: Buffer,
  headers: Record<string, string>,
  resolveSecret: ResolveWebhookSigningSecret = resolveWebhookSigningSecret,
  logger?: { warn?: (message: string) => void },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const decl = sub.declaration ?? {};
  const configuredRef = decl.signingSecretRef;
  const secretRef = webhookSigningVaultRef(configuredRef);
  if (configuredRef !== undefined && !secretRef) {
    return {
      ok: false,
      reason: "signingSecretRef is invalid",
    };
  }
  if (!secretRef) {
    if (typeof decl.signingSecretEnv === "string") {
      return { ok: false, reason: "legacy signingSecretEnv requires heal-vault-migration" };
    }
    return { ok: true };
  }
  const headerName = (
    typeof decl.signingHeader === "string" ? decl.signingHeader : "x-webhook-signature"
  ).toLowerCase();
  const algorithm = typeof decl.signingAlgorithm === "string" ? decl.signingAlgorithm : "sha256";
  const provided = headers[headerName];
  if (!provided) {
    return { ok: false, reason: `missing signature header ${headerName}` };
  }
  // Provider conventions vary on prefix ("sha256=...", "v1=,t=...", etc).
  // For the common "sha256=<hex>" GitHub form, strip the prefix; for any
  // other shape, use a provider-specific trusted verifier.
  const providedHex = provided.startsWith(`${algorithm}=`) ? provided.slice(algorithm.length + 1) : provided;
  let secret: Buffer | undefined;
  let expectedHex: string;
  try {
    secret = await resolveSecret(sub, secretRef);
    expectedHex = createHmac(algorithm, secret).update(body).digest("hex");
  } catch (error) {
    const denial = error as { name?: unknown; reason?: unknown } | null;
    const reason =
      denial && denial.name === "VaultAccessDeniedError" && typeof denial.reason === "string"
        ? denial.reason
        : undefined;
    const webhookPrincipal = flowWebhookPrincipalOf(sub);
    const approvalHint =
      reason === "policy_denied"
        ? ": ask an agent in this workspace to request access for that webhook and approve it in Vault requests or the Inbox."
        : ".";
    logger?.warn?.(
      `[runtime webhook] Vault signing secret unavailable for flow ${sub.flowName}` +
        ` (workspace ${sub.workspaceId}, item ${secretRef.id}` +
        (webhookPrincipal ? `, principal ${webhookPrincipal}` : "") +
        `${reason ? `, reason ${reason}` : ""})${approvalHint}`,
    );
    return { ok: false, reason: `hmac_verification_unavailable_${algorithm}` };
  } finally {
    secret?.fill(0);
  }
  // timingSafeEqual requires equal-length buffers
  const a = Buffer.from(providedHex, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "hmac_mismatch" };
  }
  return { ok: true };
}

function collectHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.join(", ");
    }
  }
  return out;
}

function tryParseJson(contentTypeHeader: string | undefined, body: Buffer): unknown {
  const ct = (contentTypeHeader ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct !== "application/json") {
    return null;
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

function positiveInt(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

// ---------------------------------------------------------------------------
// Generic non-flow consumer subscriptions — the third branch.
//
// Looked up in subscription_registrations. Same matching shape as flow
// triggers (filter.name === path segment), but firing routes through
// fireConsumer() in subscriptionConsumers.ts to a callback or event
// topic. Generic in-process callbacks own their authentication and do not
// receive a flow signing credential.

type ConsumerIngressDeps = {
  guards: WebhookIngressGuardController;
  limits: WebhookIngressLimits;
  nowMs: number;
  sourceIp: string;
  listConsumerSubscriptions?: typeof listSubscriptions;
  dispatchConsumer?: typeof fireConsumer;
  recordConsumerFire?: typeof recordSubscriptionFire;
};

async function tryFireConsumerSubscriptions(
  api: PlayerOnePluginApi,
  name: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConsumerIngressDeps,
): Promise<boolean> {
  let rows: SubscriptionRow[];
  try {
    rows = (deps.listConsumerSubscriptions ?? listSubscriptions)({
      eventType: "webhook.fired",
      enabledOnly: true,
    }).filter((row) => consumerSubscriptionName(row) === name);
  } catch (err) {
    api.logger?.warn?.(`[runtime webhook] subscription lookup failed: ${(err as Error).message}`);
    return false;
  }
  if (rows.length === 0) {
    return false;
  }

  const endpointRate = deps.guards.checkEndpointRateLimit(name, deps.limits, deps.nowMs);
  if (!endpointRate.ok) {
    res.setHeader("Retry-After", String(endpointRate.retryAfterSec));
    sendJson(res, 429, { ok: false, error: "rate_limited", scope: endpointRate.scope, name });
    return true;
  }

  const maxBytes = rows
    .map((r) => positiveInt((r.filter as { maxBytes?: unknown }).maxBytes, 1_000_000))
    .reduce((a, b) => Math.min(a, b), 1_000_000);

  let body: Buffer;
  try {
    body = await readBodyWithLimit(req, maxBytes, deps.limits.bodyReadTimeoutMs);
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "BODY_TOO_LARGE") {
      sendJson(res, 413, { ok: false, error: "body_too_large", maxBytes });
    } else if (e.code === "BODY_TIMEOUT") {
      sendJson(res, 408, { ok: false, error: "body_read_timeout" });
    } else {
      sendJson(res, 400, { ok: false, error: "body_read_failed" });
    }
    return true;
  }

  const headers = collectHeaders(req);
  const bodyParsed = tryParseJson(headers["content-type"], body);
  const replayEnabled = rows.some((row) => (row.filter as { replayProtection?: unknown }).replayProtection !== false);
  const replayKey = replayEnabled ? resolveConsumerReplayKey({ name, headers, body, bodyParsed }) : undefined;
  if (replayKey && !deps.guards.tryReserveConsumerReplay(replayKey, deps.nowMs)) {
    sendJson(res, 200, { ok: true, name, deduped: true, kind: "consumer" });
    return true;
  }

  const args = {
    reason: "webhook_received",
    trigger: { kind: "webhook", name },
    payload: {
      webhook: {
        name,
        headers,
        bodyRaw: body.toString("utf8"),
        bodyParsed,
        sourceIp: deps.sourceIp,
        receivedAt: new Date(deps.nowMs).toISOString(),
      },
    },
  };

  let firedCount = 0;
  try {
    for (const row of rows) {
      const result = await (deps.dispatchConsumer ?? fireConsumer)(api, row.consumer, args);
      if (result.ok) {
        firedCount += 1;
        (deps.recordConsumerFire ?? recordSubscriptionFire)(row.id);
      } else {
        api.logger?.warn?.(`[runtime webhook] consumer fire failed (${row.id}): ${result.reason}`);
      }
    }
  } finally {
    if (replayKey && firedCount === 0) {
      deps.guards.releaseConsumerReplay(replayKey);
    }
  }

  if (firedCount === 0) {
    sendJson(res, 500, { ok: false, error: "all_fires_failed", name });
    return true;
  }
  sendJson(res, 200, { ok: true, name, fired: firedCount, kind: "consumer" });
  return true;
}

/**
 * Does this ingress serve `name` today: a live one-shot registration, an
 * active flow trigger the generic route may dispatch, or an enabled consumer
 * subscription? The same three lookups, in the same terms, as the handler.
 *
 * The runtime's /hooks registry answers this route's prefix FIRST for any name
 * it owns (`gateway/server-http.ts`), so an agent endpoint created under one of
 * these names would silently take their deliveries: a flow's trigger, the phone
 * lines' callbacks, an open wait. `webhook.create` asks this before it mints a
 * named endpoint (`gateway/webhook-create.ts`).
 */
export async function webhookIngressServesName(
  name: string,
  dependencies: { getSubscriptions?: typeof getAllFlowTriggerSubscriptions } = {},
): Promise<boolean> {
  if (lookupActiveWebhook(name)) {
    return true;
  }
  const triggers = await (dependencies.getSubscriptions ?? getAllFlowTriggerSubscriptions)();
  if (
    triggers.some(
      (subscription) => subscription.state === "active" && genericWebhookSubscriptionCanDispatch(subscription, name),
    )
  ) {
    return true;
  }
  return listSubscriptions({ eventType: "webhook.fired", enabledOnly: true }).some(
    (row) => consumerSubscriptionName(row) === name,
  );
}

function consumerSubscriptionName(row: SubscriptionRow): string | null {
  const f = row.filter as { name?: unknown };
  return typeof f.name === "string" ? f.name : null;
}

// ---------------------------------------------------------------------------

function extractName(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  const parsed = new URL(url, "http://localhost");
  if (!parsed.pathname.startsWith(ROUTE_PREFIX)) {
    return null;
  }
  const remainder = parsed.pathname.slice(ROUTE_PREFIX.length);
  // Reject empty / nested paths — the registration is keyed on a single
  // segment.
  if (!remainder || remainder.includes("/")) {
    return null;
  }
  // URL-decode in case the proxy left percent-escapes in.
  try {
    return decodeURIComponent(remainder);
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

/** Client address the per-IP guards and the allowlist key on; UNKNOWN_CLIENT_IP when it cannot be determined. */
const UNKNOWN_CLIENT_IP = "unknown";

function clientIp(req: IncomingMessage, cfg?: PlayerOneConfig): string {
  const resolved = resolveRequestClientIpOrDirectLoopback(
    req,
    cfg?.gateway?.trustedProxies,
    cfg?.gateway?.allowRealIpFallback === true,
  );
  return normalizeIpAddress(resolved) ?? resolved?.trim() ?? UNKNOWN_CLIENT_IP;
}

function isInAllowlist(ip: string, cidrs: string[]): boolean {
  // An unknown client matches no allowlist, not even one that lists "unknown".
  if (ip === UNKNOWN_CLIENT_IP) {
    return false;
  }
  return cidrs.some((entry) => entry === ip || isIpInCidr(ip, entry));
}

function readBodyWithLimit(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let done = false;

    const timer = setTimeout(() => {
      if (done) {
        return;
      }
      done = true;
      const e = new Error("body read timeout");
      (e as { code?: string }).code = "BODY_TIMEOUT";
      reject(e);
      try {
        req.destroy();
      } catch {
        // ignore
      }
    }, timeoutMs);

    req.on("data", (chunk: Buffer) => {
      if (done) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        clearTimeout(timer);
        const e = new Error("body too large");
        (e as { code?: string }).code = "BODY_TOO_LARGE";
        reject(e);
        try {
          req.destroy();
        } catch {
          // ignore
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}
