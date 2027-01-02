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

import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { formatTrustedWebhookHookId, isMailHookPayload } from "../canon/outside-relay-targets.js";
import { authenticateEndpoint, replayProtectionEnabled } from "../infra/webhook-auth.js";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import { sessionNoticeProvenance, sessionNoticeTarget } from "../run-notice/mint.js";
import { runResultDelivery } from "../run-notice/notice.js";
import { readRunResult } from "../run-notice/payload.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers, ScheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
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
import type { RunNoticeSessionState } from "./run-notice-liveness.js";
import type { HookNotifyDispatchPayload, HookNotifyResult } from "./server/hooks.js";

export type RegistryDispatchResult = {
  status: number;
  body: unknown;
  /** When present, the caller records this fire outcome against the endpoint. */
  fire?: { ok: boolean; error?: string | null };
};

export type RegistryDispatchDeps = {
  /** The inbound hooks' config; null when they are off, which leaves only a session's notice servable. */
  hooksConfig: HooksConfigResolved | null;
  /** A session_notice endpoint's delivery into its session (`deliverSystemSessionInput`). */
  deliverSessionNotice?: (p: DeliverSessionInputParams) => Promise<unknown>;
  /** Checks whether a `session_notice` endpoint's target session is still live (not halted or trashed). */
  checkSessionNoticeTarget?: (sessionKey: string) => RunNoticeSessionState;
  /** Revokes an unspent `session_notice` endpoint whose target session is halted or trashed. */
  revokeUnavailableSessionNotice?: (id: string) => void;
  /** Narrows recorded creator provenance on a `session_notice` endpoint against the receiving session. */
  narrowSessionNoticeOrigin?: (params: {
    sessionKey: string;
    origin?: MessageOrigin;
    scheduledJobs?: readonly string[];
    scheduledJobMakers?: ScheduledJobMakers;
  }) => { origin?: MessageOrigin } & ScheduledJobsStamp;
  /** Spends a one-use endpoint once its post has been delivered. */
  spendEndpoint?: (id: string) => void;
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

  // 5. Dispatch by kind (notify, agent_turn and session_notice are served here).
  // A run's report into the session that minted the URL (`run-notice/`): the
  // body is read strictly and the runtime writes the notice's words, so a
  // poster chooses facts, never prose. One post, then the URL is spent.
  const noticeSession = sessionNoticeTarget(endpoint);
  if (endpoint.kind === "session_notice") {
    if (!noticeSession || !deps.deliverSessionNotice) {
      return {
        status: 500,
        body: { ok: false, error: "session notice cannot be delivered" },
        fire: { ok: false, error: "no delivery" },
      };
    }
    if (deps.checkSessionNoticeTarget) {
      const targetState = deps.checkSessionNoticeTarget(noticeSession);
      if (!targetState.live) {
        deps.revokeUnavailableSessionNotice?.(endpoint.id);
        return {
          status: 410,
          body: {
            ok: false,
            error: "endpoint_gone",
            reason: `target session is ${targetState.reason}; this notice URL is no longer active`,
          },
          fire: { ok: false, error: `session_${targetState.reason}` },
        };
      }
    }
    const read = readRunResult(payload);
    if (!read.ok) {
      return { status: 400, body: { ok: false, error: read.error }, fire: { ok: false, error: read.error } };
    }
    const prov = sessionNoticeProvenance(endpoint);
    let narrowed: ({ origin?: MessageOrigin } & ScheduledJobsStamp) | undefined;
    if (prov.originRecorded) {
      const narrow =
        deps.narrowSessionNoticeOrigin ?? (await import("../agents/turn-origin.js")).narrowNoticeOriginForSession;
      narrowed = narrow({
        sessionKey: noticeSession,
        ...(prov.origin ? { origin: prov.origin } : {}),
        ...(prov.scheduledJobs?.length ? { scheduledJobs: prov.scheduledJobs } : {}),
        ...(prov.scheduledJobMakers ? { scheduledJobMakers: prov.scheduledJobMakers } : {}),
      });
    }
    try {
      await deps.deliverSessionNotice(
        runResultDelivery({
          endpointId: endpoint.id,
          sessionKey: noticeSession,
          result: read.result,
          ...(prov.originRecorded ? { originRecorded: true, ...narrowed } : {}),
          ...(prov.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
        }),
      );
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        status: 502,
        body: { ok: false, error: "the session could not be reached" },
        fire: { ok: false, error },
      };
    }
    if (endpoint.oneShot) {
      deps.spendEndpoint?.(endpoint.id);
    }
    return { status: 200, body: { ok: true, delivered: true }, fire: { ok: true } };
  }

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
    if (!deps.hooksConfig) {
      return { status: 404, body: { ok: false, error: "inbound hooks are off" } };
    }
    const hooksConfig = deps.hooksConfig;
    // agent_turn intentionally uses the raw body as the turn input when no
    // template/message is set -- the payload IS the thing to act on.
    const message = resolveMessage(target, ctx, text);
    if (!message) {
      return { status: 400, body: { ok: false, error: "agent_turn endpoint produced an empty message" } };
    }
    const targetAgentId = resolveHookTargetAgentId(
      hooksConfig,
      typeof target.agentId === "string" ? target.agentId : undefined,
    );
    const sk = resolveHookSessionKey({
      hooksConfig,
      source: "request",
      sessionKey: typeof target.sessionKey === "string" ? target.sessionKey : undefined,
    });
    if (!sk.ok) {
      return { status: 400, body: { ok: false, error: sk.error } };
    }
    const sessionKey = normalizeHookDispatchSessionKey({ sessionKey: sk.value, targetAgentId });
    const targetProjectId =
      typeof target.projectId === "string" && target.projectId.trim() ? target.projectId.trim() : undefined;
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
      // Producer-stamped namespaced endpoint id (webhook:whk_...) from the server's registry row; never from the request body, and omitted if fed a mail payload.
      hookSourceId: isMailHookPayload(payload) ? undefined : formatTrustedWebhookHookId(endpoint.id),
      // Producer-configured Project id from the server's registry row; never from the request body.
      ...(targetProjectId ? { projectId: targetProjectId } : {}),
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
