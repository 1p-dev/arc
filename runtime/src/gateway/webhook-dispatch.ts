// Dispatch logic for the runtime /hooks registry fall-through (Plan 04, slice
// 2.3b). When an inbound POST /hooks/<name> matches no built-in and no config
// mapping, the handler resolves an agent/runtime registry endpoint and routes
// here. Kept as a pure, dependency-injected function so the security-sensitive
// routing (auth -> content-type -> replay -> dispatch-by-kind -> status mapping)
// is unit-testable with mocked dispatchers; server-http.ts is only the thin IO
// shim (read raw body, compute client IP, write the response, record the fire).
//
// Auth is per-endpoint and fail-CLOSED (webhook-auth.ts): the shared runtime
// hooks bearer is NOT accepted here -- agent endpoints carry their own secret.

import { authenticateEndpoint, replayProtectionEnabled } from "../infra/webhook-auth.js";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import { type HookMappingContext, renderTemplate } from "./hooks-mapping.js";
import {
  type HookMessageChannel,
  type HooksConfigResolved,
  type HookAgentDispatchPayload,
  normalizeHookDispatchSessionKey,
  resolveHookIdempotencyKey,
  resolveHookSessionKey,
  resolveHookTargetAgentId,
} from "./hooks.js";
import type { HookNotifyDispatchPayload, HookNotifyResult } from "./server/hooks.js";

export type RegistryDispatchResult = {
  status: number;
  body: unknown;
  /** When present, the caller records this fire outcome against the endpoint. */
  fire?: { ok: boolean; error?: string | null };
};

export type RegistryDispatchDeps = {
  hooksConfig: HooksConfigResolved;
  dispatchNotify: (p: HookNotifyDispatchPayload) => Promise<HookNotifyResult>;
  dispatchAgent: (p: HookAgentDispatchPayload) => string;
  /** Optional replay store; omit to disable dedup. check() returns a cached runId. */
  replay?: {
    check: (key: string) => string | undefined;
    remember: (key: string, runId: string) => void;
  };
  env?: NodeJS.ProcessEnv;
};

const NOTIFY_REPLAY_SENTINEL = "notify";

export async function dispatchRegistryEndpoint(
  params: {
    endpoint: WebhookEndpoint;
    requestName: string;
    rawBody: Buffer;
    headers: Record<string, string>;
    token: string | undefined;
    clientIp: string | null | undefined;
    url: URL;
  },
  deps: RegistryDispatchDeps,
): Promise<RegistryDispatchResult> {
  const { endpoint, requestName, rawBody, headers, token, clientIp, url } = params;

  // 1. Per-endpoint auth (path / bearer / hmac) + CIDR. Fail-closed.
  const auth = authenticateEndpoint({
    endpoint,
    requestName,
    token,
    rawBody,
    headers,
    clientIp,
    env: deps.env,
  });
  if (!auth.ok) {
    return {
      status: auth.status,
      body: { ok: false, error: auth.reason },
      fire: { ok: false, error: auth.reason },
    };
  }

  // 2. Content-type allowlist (when the endpoint constrains it). These rejections
  // are past the auth gate (the caller authenticated), so record a failed fire for
  // audit -- consistent with the auth-failure and dispatch-failure paths.
  if (endpoint.contentTypes.length > 0) {
    const ct = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!endpoint.contentTypes.map((c) => c.toLowerCase()).includes(ct)) {
      return {
        status: 415,
        body: { ok: false, error: "unsupported content-type" },
        fire: { ok: false, error: "unsupported content-type" },
      };
    }
  }

  // 3. Parse JSON body (empty allowed; non-object/array tolerated as {}).
  const text = rawBody.toString("utf8").trim();
  let payload: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      return {
        status: 400,
        body: { ok: false, error: "invalid JSON body" },
        fire: { ok: false, error: "invalid JSON body" },
      };
    }
  }

  // 4. Replay dedup (default on except flow_trigger; needs an idempotency key
  // from the Idempotency-Key header or payload.idempotencyKey).
  const idempotencyKey = resolveHookIdempotencyKey({ payload, headers });
  const replayKey =
    deps.replay && replayProtectionEnabled(endpoint) && idempotencyKey
      ? `endpoint:${endpoint.id}:${idempotencyKey}`
      : undefined;
  if (replayKey) {
    const cached = deps.replay?.check(replayKey);
    if (cached) {
      return {
        status: 200,
        body: { ok: true, deduped: true, runId: cached === NOTIFY_REPLAY_SENTINEL ? undefined : cached },
      };
    }
  }

  const ctx: HookMappingContext = { payload, headers, url, path: requestName };
  const target = endpoint.target ?? {};

  // 5. Dispatch by kind (only notify / agent_turn are served here).
  if (endpoint.kind === "notify") {
    // notify falls back to a NEUTRAL default (never the raw body) so a
    // template-less endpoint cannot accidentally relay an attacker-controlled
    // payload as the message. To relay payload fields, set a messageTemplate.
    const message = resolveMessage(target, ctx, `Webhook "${endpoint.name}" received`);
    if (!message) {
      return { status: 400, body: { ok: false, error: "notify endpoint produced an empty message" } };
    }
    const result = await deps.dispatchNotify({
      message,
      channel: asChannel(target.channel),
      to: typeof target.to === "string" ? target.to : undefined,
      accountId: typeof target.accountId === "string" ? target.accountId : undefined,
    });
    if (!result.ok) {
      return {
        status: result.status,
        body: { ok: false, error: result.error },
        fire: { ok: false, error: result.error },
      };
    }
    if (replayKey) {
      deps.replay?.remember(replayKey, NOTIFY_REPLAY_SENTINEL);
    }
    return { status: 200, body: { ok: true, delivered: true }, fire: { ok: true } };
  }

  if (endpoint.kind === "agent_turn") {
    // agent_turn intentionally uses the raw body as the turn input when no
    // template/message is set -- the payload IS the thing to act on.
    const message = resolveMessage(target, ctx, text);
    if (!message) {
      return { status: 400, body: { ok: false, error: "agent_turn endpoint produced an empty message" } };
    }
    const targetAgentId = resolveHookTargetAgentId(
      deps.hooksConfig,
      typeof target.agentId === "string" ? target.agentId : undefined,
    );
    const sk = resolveHookSessionKey({
      hooksConfig: deps.hooksConfig,
      source: "request",
      sessionKey: typeof target.sessionKey === "string" ? target.sessionKey : undefined,
    });
    if (!sk.ok) {
      return { status: 400, body: { ok: false, error: sk.error } };
    }
    const sessionKey = normalizeHookDispatchSessionKey({ sessionKey: sk.value, targetAgentId });
    const runId = deps.dispatchAgent({
      message,
      name: endpoint.name,
      agentId: targetAgentId,
      wakeMode: target.wakeMode === "now" ? "now" : "next-sentry",
      sessionKey,
      deliver: target.deliver !== false,
      channel: asChannel(target.channel) ?? "last",
      to: typeof target.to === "string" ? target.to : undefined,
      model: typeof target.model === "string" ? target.model : undefined,
      thinking: typeof target.thinking === "string" ? target.thinking : undefined,
      timeoutSeconds: typeof target.timeoutSeconds === "number" ? target.timeoutSeconds : undefined,
      idempotencyKey,
      // Inbound webhook bodies are untrusted external content.
      allowUnsafeExternalContent: false,
      externalContentSource: "webhook",
    });
    if (replayKey) {
      deps.replay?.remember(replayKey, runId);
    }
    return { status: 200, body: { ok: true, runId }, fire: { ok: true } };
  }

  return { status: 400, body: { ok: false, error: `endpoint kind ${endpoint.kind} is not servable here` } };
}

/**
 * Render the endpoint's message: messageTemplate/textTemplate against the
 * payload, then a literal target.message, then the caller-supplied fallback
 * (a neutral string for notify; the raw body for agent_turn).
 */
function resolveMessage(target: Record<string, unknown>, ctx: HookMappingContext, fallback: string): string {
  const tmpl =
    typeof target.messageTemplate === "string"
      ? target.messageTemplate
      : typeof target.textTemplate === "string"
        ? target.textTemplate
        : undefined;
  if (tmpl) {
    const rendered = renderTemplate(tmpl, ctx).trim();
    if (rendered) {
      return rendered;
    }
  }
  if (typeof target.message === "string" && target.message.trim()) {
    return target.message.trim();
  }
  return fallback;
}

function asChannel(v: unknown): HookMessageChannel | undefined {
  return typeof v === "string" && v ? (v as HookMessageChannel) : undefined;
}
