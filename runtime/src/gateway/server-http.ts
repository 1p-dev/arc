import { createHash } from "node:crypto";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { TlsOptions } from "node:tls";
import type { WebSocketServer } from "ws";
// The light surface, not `api.ts`, which loads the Slack web client (see light-runtime-api.ts).
import { handleSlackHttpRequest } from "../../extensions/slack/light-runtime-api.js";
import { serveAgentAvatarToOutside } from "../agents/avatar-outside.js";
import { resolveAgentAvatar } from "../agents/identity-avatar.js";
import { handleBrowserLoginHttpRequest, handleBrowserLoginUpgrade } from "../browser/human-login.js";
import { isMailHookPayload } from "../canon/outside-relay-targets.js";
import { HOOK_TOKEN_HEADER } from "../canon/wire-headers.js";
import type { CanvasHostHandler } from "../canvas-host/server.js";
import { CANVAS_WS_PATH } from "../canvas-host/surface.js";
import { loadConfig } from "../config/config.js";
import { isRequestBodyLimitError, readRequestBodyWithLimit, requestBodyErrorToText } from "../infra/http-body.js";
import {
  getEndpointByName,
  getLatestRevokedSessionNoticeByName,
  recordEndpointFireByName,
  resolveEndpoint,
  type WebhookEndpoint,
  type WebhookEndpointKind,
  revokeEndpoint,
} from "../infra/webhook-endpoints.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { sessionNoticeTarget } from "../run-notice/mint.js";
import { resolveHookExternalContentSource as resolveHookExternalContentSourceFromSession } from "../security/external-content.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH,
  createAuthRateLimiter,
  normalizeRateLimitClientIp,
  type AuthRateLimiter,
} from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type GatewayAuthResult, type ResolvedGatewayAuth } from "./auth.js";
import { normalizeCanvasScopedUrl } from "./canvas-capability.js";
import { answerContentHostRequest, isContentHostRequest } from "./content-origin.js";
import { handleControlUiAvatarRequest, handleControlUiHttpRequest, type ControlUiRootState } from "./control-ui.js";
import { applyHookMappings } from "./hooks-mapping.js";
import {
  extractHookToken,
  getHookAgentPolicyError,
  getHookChannelError,
  type HookAgentDispatchPayload,
  type HookMessageChannel,
  type HooksConfigResolved,
  isHookAgentAllowed,
  normalizeAgentPayload,
  normalizeHookHeaders,
  resolveHookIdempotencyKey,
  normalizeWakePayload,
  readJsonBody,
  normalizeHookDispatchSessionKey,
  resolveHookSessionKey,
  resolveHookTargetAgentId,
  resolveHookChannel,
  resolveHookDeliver,
  PUBLIC_HOOKS_PREFIX,
} from "./hooks.js";
import { sendGatewayAuthFailure, setDefaultSecurityHeaders } from "./http-common.js";
import { getBearerToken } from "./http-utils.js";
import {
  isLocalRuntimeGatewayCapabilityToken,
  resolveLocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";
import { isDirectLoopbackRequest, resolveRequestClientIpOrDirectLoopback } from "./net.js";
import { handleOpenAiHttpRequest } from "./openai-http.js";
import { handleOpenAiModelsHttpRequest } from "./openai-models-http.js";
import { handleOpenResponsesHttpRequest } from "./openresponses-http.js";
import { handlePlayerOnePlansHttpRequest } from "./player-one-plans-http.js";
import { handleProtocolProxyHttpRequest } from "./protocol-proxy-http.js";
import { handlePublicUrlHttpRequest } from "./public-url-http.js";
import { handlePushGatewayKeyHttpRequest } from "./push-gateway-key-http.js";
import { answerRouterHostRequest, isRouterHostRequest } from "./router-origin.js";
import { checkRunNoticeSessionLive } from "./run-notice-liveness.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "./server-constants.js";
import { authorizeCanvasRequest, enforcePluginRouteGatewayAuth, isCanvasPath } from "./server/http-auth.js";
import {
  isProtectedPluginRoutePathFromContext,
  resolvePluginRoutePathContext,
  type PluginHttpRequestHandler,
  type PluginRoutePathContext,
} from "./server/plugins-http.js";
import type { ReadinessChecker } from "./server/readiness.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { handleSessionKillHttpRequest } from "./session-kill-http.js";
import { handleSessionHistoryHttpRequest } from "./sessions-history-http.js";
import { handleToolsInvokeHttpRequest } from "./tools-invoke-http.js";
import { dispatchRegistryEndpoint } from "./webhook-dispatch.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

export type PlayerOneHttpRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

const HOOK_AUTH_FAILURE_LIMIT = 20;
const HOOK_AUTH_FAILURE_WINDOW_MS = 60_000;

type HookDispatchers = {
  dispatchWakeHook: (value: { text: string; mode: "now" | "next-sentry" }) => void;
  dispatchAgentHook: (value: HookAgentDispatchPayload) => string;
  dispatchNotifyHook: (value: {
    message: string;
    channel?: HookMessageChannel;
    to?: string;
    accountId?: string;
  }) => Promise<{ ok: true } | { ok: false; error: string; status: number }>;
};

function isGmailHookPath(subPath: string): boolean {
  const path = subPath.trim().toLowerCase();
  return path === "gmail" || path.startsWith("gmail/");
}

/** The Gmail hook's own address, as the mapping's path is compared: the mail its model setting names an account for. */
function isGmailHookAddress(subPath: string): boolean {
  return subPath.trim().replace(/^\/+|\/+$/g, "") === "gmail";
}

function resolveMappedHookExternalContentSource(params: {
  subPath: string;
  payload: Record<string, unknown>;
  sessionKey: string;
}) {
  const normalizedSubPath = params.subPath.trim().toLowerCase();
  const payloadSource = typeof params.payload.source === "string" ? params.payload.source.trim().toLowerCase() : "";
  if (isGmailHookPath(normalizedSubPath) || payloadSource === "gmail") {
    return "gmail" as const;
  }
  return resolveHookExternalContentSourceFromSession(params.sessionKey) ?? "webhook";
}

export type HookClientIpConfig = Readonly<{
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
}>;

type HookReplayEntry = {
  ts: number;
  runId: string;
};

type HookReplayScope = {
  pathKey: string;
  token: string | undefined;
  idempotencyKey?: string;
  dispatchScope: Record<string, unknown>;
};

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

const GATEWAY_PROBE_STATUS_BY_PATH = new Map<string, "live" | "ready">([
  ["/health", "live"],
  ["/healthz", "live"],
  ["/ready", "ready"],
  ["/readyz", "ready"],
]);
const MATTERMOST_SLASH_CALLBACK_PATH = "/api/channels/mattermost/command";

function resolveMattermostSlashCallbackPaths(configSnapshot: ReturnType<typeof loadConfig>): Set<string> {
  const callbackPaths = new Set<string>([MATTERMOST_SLASH_CALLBACK_PATH]);
  const isMattermostCommandCallbackPath = (path: string): boolean =>
    path === MATTERMOST_SLASH_CALLBACK_PATH || path.startsWith("/api/channels/mattermost/");

  const normalizeCallbackPath = (value: unknown): string => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) {
      return MATTERMOST_SLASH_CALLBACK_PATH;
    }
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  };

  const tryAddCallbackUrlPath = (rawUrl: unknown) => {
    if (typeof rawUrl !== "string") {
      return;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      return;
    }
    try {
      const pathname = new URL(trimmed).pathname;
      if (pathname && isMattermostCommandCallbackPath(pathname)) {
        callbackPaths.add(pathname);
      }
    } catch {
      // Ignore invalid callback URLs in config and keep default path behavior.
    }
  };

  const mmRaw = configSnapshot.channels?.mattermost as Record<string, unknown> | undefined;
  const addMmCommands = (raw: unknown) => {
    if (raw == null || typeof raw !== "object") {
      return;
    }
    const commands = raw as Record<string, unknown>;
    const callbackPath = normalizeCallbackPath(commands.callbackPath);
    if (isMattermostCommandCallbackPath(callbackPath)) {
      callbackPaths.add(callbackPath);
    }
    tryAddCallbackUrlPath(commands.callbackUrl);
  };

  addMmCommands(mmRaw?.commands);
  const accountsRaw = (mmRaw?.accounts ?? {}) as Record<string, unknown>;
  for (const accountId of Object.keys(accountsRaw)) {
    const accountCfg = accountsRaw[accountId] as Record<string, unknown> | undefined;
    addMmCommands(accountCfg?.commands);
  }

  return callbackPaths;
}

function shouldEnforceDefaultPluginGatewayAuth(pathContext: PluginRoutePathContext): boolean {
  return (
    pathContext.malformedEncoding ||
    pathContext.decodePassLimitReached ||
    isProtectedPluginRoutePathFromContext(pathContext)
  );
}

async function canRevealReadinessDetails(params: {
  req: IncomingMessage;
  resolvedAuth: ResolvedGatewayAuth;
  trustedProxies: string[];
  allowRealIpFallback: boolean;
}): Promise<boolean> {
  // Direct host readiness probes carry no bearer token and must still see
  // failing channels and uptime when a loopback reverse proxy is in
  // `gateway.trustedProxies`. Any proxied request carries forwarding headers
  // (or a non-loopback Host) and falls through to bearer auth below.
  if (isDirectLoopbackRequest(params.req)) {
    return true;
  }
  if (params.resolvedAuth.mode === "none") {
    return false;
  }

  const bearerToken = getBearerToken(params.req);
  const authResult = await authorizeHttpGatewayConnect({
    auth: params.resolvedAuth,
    connectAuth: bearerToken ? { token: bearerToken, password: bearerToken } : null,
    req: params.req,
    trustedProxies: params.trustedProxies,
    allowRealIpFallback: params.allowRealIpFallback,
    allowPlatformCaller: false,
  });
  return authResult.ok;
}

async function handleGatewayProbeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  requestPath: string,
  resolvedAuth: ResolvedGatewayAuth,
  trustedProxies: string[],
  allowRealIpFallback: boolean,
  getReadiness?: ReadinessChecker,
): Promise<boolean> {
  const status = GATEWAY_PROBE_STATUS_BY_PATH.get(requestPath);
  if (!status) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Method Not Allowed");
    return true;
  }

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");

  let statusCode: number;
  let body: string;
  if (status === "ready" && getReadiness) {
    const includeDetails = await canRevealReadinessDetails({
      req,
      resolvedAuth,
      trustedProxies,
      allowRealIpFallback,
    });
    try {
      const result = getReadiness();
      statusCode = result.ready ? 200 : 503;
      body = JSON.stringify(includeDetails ? result : { ready: result.ready });
    } catch {
      statusCode = 503;
      body = JSON.stringify(includeDetails ? { ready: false, failing: ["internal"], uptimeMs: 0 } : { ready: false });
    }
  } else {
    statusCode = 200;
    body = JSON.stringify({ ok: true, status });
  }
  res.statusCode = statusCode;
  res.end(method === "HEAD" ? undefined : body);
  return true;
}

function writeUpgradeAuthFailure(socket: { write: (chunk: string) => void }, auth: GatewayAuthResult) {
  if (auth.rateLimited) {
    const retryAfterSeconds =
      auth.retryAfterMs && auth.retryAfterMs > 0 ? Math.ceil(auth.retryAfterMs / 1000) : undefined;
    socket.write(
      [
        "HTTP/1.1 429 Too Many Requests",
        retryAfterSeconds ? `Retry-After: ${retryAfterSeconds}` : undefined,
        "Content-Type: application/json; charset=utf-8",
        "Connection: close",
        "",
        JSON.stringify({
          error: {
            message: "Too many failed authentication attempts. Please try again later.",
            type: "rate_limited",
          },
        }),
      ]
        .filter(Boolean)
        .join("\r\n"),
    );
    return;
  }
  socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
}

export type HooksRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
export type ConnectionRequestHandler = HooksRequestHandler;

type GatewayHttpRequestStage = {
  name: string;
  run: () => Promise<boolean> | boolean;
};

async function runGatewayHttpRequestStages(stages: readonly GatewayHttpRequestStage[]): Promise<boolean> {
  for (const stage of stages) {
    if (await stage.run()) {
      return true;
    }
  }
  return false;
}

function buildPluginRequestStages(params: {
  req: IncomingMessage;
  res: ServerResponse;
  requestPath: string;
  mattermostSlashCallbackPaths: ReadonlySet<string>;
  pluginPathContext: PluginRoutePathContext | null;
  handlePluginRequest?: PluginHttpRequestHandler;
  shouldEnforcePluginGatewayAuth?: (pathContext: PluginRoutePathContext) => boolean;
  resolvedAuth: ResolvedGatewayAuth;
  trustedProxies: string[];
  allowRealIpFallback: boolean;
  rateLimiter?: AuthRateLimiter;
}): GatewayHttpRequestStage[] {
  if (!params.handlePluginRequest) {
    return [];
  }
  let pluginGatewayAuthSatisfied = false;
  return [
    {
      name: "plugin-auth",
      run: async () => {
        if (params.mattermostSlashCallbackPaths.has(params.requestPath)) {
          return false;
        }
        const pathContext = params.pluginPathContext ?? resolvePluginRoutePathContext(params.requestPath);
        if (!(params.shouldEnforcePluginGatewayAuth ?? shouldEnforceDefaultPluginGatewayAuth)(pathContext)) {
          return false;
        }
        const pluginAuthOk = await enforcePluginRouteGatewayAuth({
          req: params.req,
          res: params.res,
          auth: params.resolvedAuth,
          trustedProxies: params.trustedProxies,
          allowRealIpFallback: params.allowRealIpFallback,
          rateLimiter: params.rateLimiter,
        });
        if (!pluginAuthOk) {
          return true;
        }
        pluginGatewayAuthSatisfied = true;
        return false;
      },
    },
    {
      name: "plugin-http",
      run: () => {
        const pathContext = params.pluginPathContext ?? resolvePluginRoutePathContext(params.requestPath);
        return (
          params.handlePluginRequest?.(params.req, params.res, pathContext, {
            gatewayAuthSatisfied: pluginGatewayAuthSatisfied,
          }) ?? false
        );
      },
    },
  ];
}

/**
 * Does the runtime own this hook name, i.e. may it answer for it on the shared
 * `/webhooks/` prefix? Only used for alias requests: the plugin ingress owns the
 * same prefix for its own rows, so anything we do not positively recognise has to
 * fall through to it. Built-ins and operator mappings are checked from config so a
 * best-effort registry reconcile that failed cannot take the route down with it;
 * the registry lookup then covers agent- and runtime-created endpoints. Any
 * registry error means "not ours", which fails toward the plugin rather than 500.
 */
function isGatewayOwnedHookName(name: string, hooksConfig: HooksConfigResolved): boolean {
  if (!name) {
    return false;
  }
  if (name === "wake" || name === "agent") {
    return true;
  }
  if (hooksConfig.mappings.some((mapping) => mapping.matchPath === name)) {
    return true;
  }
  return lookupGatewayRegistryEndpoint(name) !== null;
}

/** Percent-decoded path segment, or the raw one when the escape is malformed. */
function decodeHookSubPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // A malformed escape cannot equal any stored name, so leaving it raw simply
    // reaches the normal not-found answer instead of throwing mid-request.
    return raw;
  }
}

type GatewayRegistryLookup =
  | { kind: "active"; endpoint: WebhookEndpoint }
  | {
      kind: "inactive";
      status: number;
      error: string;
      reason: string;
      endpointKind?: WebhookEndpointKind;
      endpointId?: string;
      sessionKey?: string;
    };

/**
 * Resolve a name against the runtime registry, distinguishing "no such endpoint"
 * from "exists but is not callable right now" (#405).
 *
 * `resolveEndpoint` filters on enabled and expiry, so a disabled or expired
 * endpoint would look identical to a name that never existed: the runtime would
 * disown it and the plugin answer `unknown_or_expired`. Owning the name lets us say which it is.
 *
 * Inactive rows are only claimed here for agent- and runtime-created endpoints,
 * the same scope the dispatch branch takes over. Config-source rows stay on the
 * shared-bearer path and check their disabled override after bearer auth, so
 * unauthenticated requests never learn whether a disabled config hook exists.
 */
const ENDPOINT_DISABLED_RESPONSE = {
  status: 403,
  error: "endpoint_disabled",
  reason: "this webhook exists but is currently disabled; re-enable it to accept requests",
} as const;

function lookupGatewayRegistryEndpoint(name: string, nowMs: number = Date.now()): GatewayRegistryLookup | null {
  try {
    const active = resolveEndpoint(name, nowMs);
    if (active) {
      return { kind: "active", endpoint: active };
    }
    const row = getEndpointByName(name); // excludes revoked rows
    if (!row) {
      const revoked = getLatestRevokedSessionNoticeByName(name);
      if (revoked?.revokedReason === "run_terminated") {
        return {
          kind: "inactive",
          status: 410,
          error: "endpoint_gone",
          reason: "the target session was halted or ended; this notice URL is no longer active",
          endpointKind: "session_notice",
          endpointId: revoked.id,
          sessionKey: sessionNoticeTarget(revoked),
        };
      }
      return null;
    }
    if (row.source !== "agent" && row.source !== "runtime") {
      return null;
    }
    if (!row.enabled) {
      return {
        kind: "inactive",
        ...ENDPOINT_DISABLED_RESPONSE,
        endpointKind: row.kind,
        endpointId: row.id,
        sessionKey: sessionNoticeTarget(row),
      };
    }
    if (typeof row.expiresAt === "number" && row.expiresAt <= nowMs) {
      return {
        kind: "inactive",
        status: 410,
        error: "endpoint_expired",
        reason: "this webhook has expired; create a new one to accept requests",
        endpointKind: row.kind,
        endpointId: row.id,
        sessionKey: sessionNoticeTarget(row),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Honour an operator's UI disable override on a config-source webhook row
 * (`source = "config"`). Runs after shared-bearer auth so unauthenticated
 * callers cannot probe disabled config hook names, and fails open if the
 * registry is unavailable.
 */
function findDisabledConfigHookEndpoint(name: string): typeof ENDPOINT_DISABLED_RESPONSE | null {
  try {
    const row = getEndpointByName(name); // excludes revoked rows
    if (!row || row.source !== "config" || row.enabled) {
      return null;
    }
    return ENDPOINT_DISABLED_RESPONSE;
  } catch {
    return null;
  }
}

export function createHooksRequestHandler(
  opts: {
    getHooksConfig: () => HooksConfigResolved | null;
    bindHost: string;
    port: number;
    logHooks: SubsystemLogger;
    getClientIpConfig?: () => HookClientIpConfig;
  } & HookDispatchers,
): HooksRequestHandler {
  const { getHooksConfig, logHooks, dispatchAgentHook, dispatchWakeHook, dispatchNotifyHook, getClientIpConfig } = opts;
  const hookReplayCache = new Map<string, HookReplayEntry>();
  const hookAuthLimiter = createAuthRateLimiter({
    maxAttempts: HOOK_AUTH_FAILURE_LIMIT,
    windowMs: HOOK_AUTH_FAILURE_WINDOW_MS,
    lockoutMs: HOOK_AUTH_FAILURE_WINDOW_MS,
    exemptLoopback: false,
    // Handler lifetimes are tied to gateway runtime/tests; skip background timer fanout.
    pruneIntervalMs: 0,
  });

  const resolveHookClientKey = (req: IncomingMessage): string => {
    const clientIpConfig = getClientIpConfig?.();
    const clientIp = resolveRequestClientIpOrDirectLoopback(
      req,
      clientIpConfig?.trustedProxies,
      clientIpConfig?.allowRealIpFallback === true,
    );
    return normalizeRateLimitClientIp(clientIp);
  };

  const pruneHookReplayCache = (now: number) => {
    const cutoff = now - DEDUPE_TTL_MS;
    for (const [key, entry] of hookReplayCache) {
      if (entry.ts < cutoff) {
        hookReplayCache.delete(key);
      }
    }
    while (hookReplayCache.size > DEDUPE_MAX) {
      const oldestKey = hookReplayCache.keys().next().value;
      if (!oldestKey) {
        break;
      }
      hookReplayCache.delete(oldestKey);
    }
  };

  const buildHookReplayCacheKey = (params: HookReplayScope): string | undefined => {
    const idem = params.idempotencyKey?.trim();
    if (!idem) {
      return undefined;
    }
    const tokenFingerprint = createHash("sha256")
      .update(params.token ?? "", "utf8")
      .digest("hex");
    const idempotencyFingerprint = createHash("sha256").update(idem, "utf8").digest("hex");
    const scopeFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          pathKey: params.pathKey,
          dispatchScope: params.dispatchScope,
        }),
        "utf8",
      )
      .digest("hex");
    return `${tokenFingerprint}:${scopeFingerprint}:${idempotencyFingerprint}`;
  };

  const resolveCachedHookRunId = (key: string | undefined, now: number): string | undefined => {
    if (!key) {
      return undefined;
    }
    pruneHookReplayCache(now);
    const cached = hookReplayCache.get(key);
    if (!cached) {
      return undefined;
    }
    hookReplayCache.delete(key);
    hookReplayCache.set(key, cached);
    return cached.runId;
  };

  const rememberHookRunId = (key: string | undefined, runId: string, now: number) => {
    if (!key) {
      return;
    }
    hookReplayCache.delete(key);
    hookReplayCache.set(key, { ts: now, runId });
    pruneHookReplayCache(now);
  };

  // Plan 04 slice 2.3b: serve an agent/runtime registry endpoint. Reads the raw
  // body (HMAC needs the exact bytes), resolves the trusted-proxy client IP, then
  // delegates the auth/replay/dispatch decision to dispatchRegistryEndpoint (pure
  // + unit-tested). This shim only does IO + the rate-limit accounting that
  // mirrors the shared-bearer path.
  const handleRegistryEndpoint = async (
    req: IncomingMessage,
    res: ServerResponse,
    endpoint: WebhookEndpoint,
    requestName: string,
    url: URL,
    hooksConfig: HooksConfigResolved | null,
  ): Promise<boolean> => {
    let rawText: string;
    try {
      rawText = await readRequestBodyWithLimit(req, { maxBytes: endpoint.maxBytes });
    } catch (err) {
      if (isRequestBodyLimitError(err)) {
        const status = err.code === "PAYLOAD_TOO_LARGE" ? 413 : err.code === "REQUEST_BODY_TIMEOUT" ? 408 : 400;
        sendJson(res, status, { ok: false, error: requestBodyErrorToText(err.code) });
        return true;
      }
      sendJson(res, 400, { ok: false, error: "could not read request body" });
      return true;
    }

    const headers = normalizeHookHeaders(req);
    const token = extractHookToken(req); // secret-scan-ok: reads the request auth header, not a literal secret
    const clientKey = resolveHookClientKey(req);
    const clientIpConfig = getClientIpConfig?.();
    // Unknown stays null: `authenticateEndpoint` refuses it under any ipAllowlist.
    const clientIp =
      resolveRequestClientIpOrDirectLoopback(
        req,
        clientIpConfig?.trustedProxies,
        clientIpConfig?.allowRealIpFallback === true,
      ) ?? null;
    const now = Date.now();

    let fireRecordedOnDispatch = false;
    const result = await dispatchRegistryEndpoint(
      {
        endpoint,
        requestName,
        rawBody: Buffer.from(rawText, "utf8"),
        headers,
        token,
        clientIp,
        url,
      },
      {
        hooksConfig,
        dispatchNotify: dispatchNotifyHook,
        dispatchAgent: (payload) => {
          recordEndpointFireByName(endpoint.name, { ok: true }, now);
          fireRecordedOnDispatch = true;
          const meta = { endpointName: endpoint.name, endpointId: endpoint.id, acceptedAtMs: now };
          return dispatchAgentHook({ ...payload, ...meta });
        },
        // A run's report into the session that minted it (`run-notice/`), through the durable queue.
        deliverSessionNotice: async (delivery) =>
          (await import("../agents/session-input/system-delivery.js")).deliverSystemSessionInput(delivery),
        checkSessionNoticeTarget: (sessionKey) => checkRunNoticeSessionLive(sessionKey, { ignoreMissing: true }),
        revokeUnavailableSessionNotice: (id) => {
          revokeEndpoint(id, "run_terminated");
        },
        spendEndpoint: (id) => {
          revokeEndpoint(id, "one_shot_fired");
        },
        replay: {
          check: (key) => resolveCachedHookRunId(key, now),
          remember: (key, runId) => rememberHookRunId(key, runId, now),
        },
      },
    );

    // Mirror the shared-bearer path: throttle repeated auth failures per client.
    if (result.status === 401 || result.status === 403) {
      const throttle = hookAuthLimiter.check(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);
      if (!throttle.allowed) {
        const retryAfter = throttle.retryAfterMs > 0 ? Math.ceil(throttle.retryAfterMs / 1000) : 1;
        res.statusCode = 429;
        res.setHeader("Retry-After", String(retryAfter));
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Too Many Requests");
        return true;
      }
      hookAuthLimiter.recordFailure(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);
    } else {
      hookAuthLimiter.reset(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);
    }

    if (result.fire && !fireRecordedOnDispatch) {
      recordEndpointFireByName(endpoint.name, result.fire);
    }
    if (endpoint.kind === "session_notice" && result.status >= 400) {
      const bodyError =
        result.body &&
        typeof result.body === "object" &&
        "error" in result.body &&
        typeof result.body.error === "string"
          ? result.body.error
          : undefined;
      const rawError = result.fire?.error ?? bodyError ?? "unknown";
      logHooks.warn(
        `evt=run-notice-post-failed endpointId=${endpoint.id} sessionKey=${sessionNoticeTarget(endpoint) ?? "unknown"} ` +
          `status=${result.status} error=${JSON.stringify(rawError)}`,
      );
    }
    sendJson(res, result.status, result.body);
    return true;
  };

  // With the inbound hooks off, the one thing this route still answers: a POST to an active session_notice endpoint on
  // the public prefix. Every other request goes on to the plugin's ingress untouched, as it did.
  const serveSessionNoticeWithoutHooks = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(`${PUBLIC_HOOKS_PREFIX}/`)) {
      return false;
    }
    const name = decodeHookSubPath(url.pathname.slice(PUBLIC_HOOKS_PREFIX.length).replace(/^\/+/, ""));
    const lookup = name ? lookupGatewayRegistryEndpoint(name) : null;
    const isSessionNoticeActive = lookup?.kind === "active" && lookup.endpoint.kind === "session_notice";
    const isSessionNoticeInactive = lookup?.kind === "inactive" && lookup.endpointKind === "session_notice";
    if (!isSessionNoticeActive && !isSessionNoticeInactive) {
      return false;
    }
    if (url.searchParams.has("token") || req.method !== "POST") {
      res.statusCode = req.method !== "POST" ? 405 : 400;
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
      }
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(req.method !== "POST" ? "Method Not Allowed" : "Query parameters are not allowed.");
      return true;
    }
    if (lookup.kind === "inactive") {
      logHooks.warn(
        `evt=run-notice-post-failed endpointId=${lookup.endpointId ?? "unknown"} sessionKey=${lookup.sessionKey ?? "unknown"} ` +
          `status=${lookup.status} error=${JSON.stringify(lookup.error)}`,
      );
      sendJson(res, lookup.status, {
        ok: false,
        error: lookup.error,
        reason: lookup.reason,
      });
      return true;
    }
    return await handleRegistryEndpoint(req, res, lookup.endpoint, name, url, null);
  };

  return async (req, res) => {
    const hooksConfig = getHooksConfig();
    if (!hooksConfig) {
      // A session's run-notice URL is served with the hooks off too (`run-notice/mint.ts`): it is the session's own
      // and needs none of the hooks' targets. Anything else on the prefix stays the plugin's.
      return await serveSessionNoticeWithoutHooks(req, res);
    }
    // Only pathname/search are used here; keep the base host fixed so bind-host
    // representation (e.g. IPv6 wildcards) cannot break request parsing.
    const url = new URL(req.url ?? "/", "http://localhost");
    const basePath = hooksConfig.basePath;
    const onBasePath = url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
    // Runtime hooks also answer on the public `/webhooks/` prefix, because that is
    // the prefix tenant ingress actually routes here and the one webhook.list hands
    // out. The plugin's own ingress owns the same prefix for its one-shot, flow
    // trigger and consumer rows, so an alias request whose name we do not own must
    // fall through to it completely untouched -- resolve the name BEFORE the query
    // token, method and empty-path guards, or we would answer for the plugin.
    // Deliberately not `!onBasePath &&`: an operator who sets hooks.path to
    // /webhooks makes both true, and the ownership check has to win there or the
    // runtime would answer 401 for every plugin-owned endpoint on the prefix.
    const onPublicPrefix = url.pathname === PUBLIC_HOOKS_PREFIX || url.pathname.startsWith(`${PUBLIC_HOOKS_PREFIX}/`);
    if (!onBasePath && !onPublicPrefix) {
      return false;
    }

    const matchedPrefix = onBasePath ? basePath : PUBLIC_HOOKS_PREFIX;
    // Decode ONCE, here. Endpoint names are stored decoded, and the plugin ingress
    // decodes its own segment (webhookIngress.extractName), so a runtime that
    // compared the raw segment disagreed with both: "my hook" arrived as
    // "my%20hook", missed every lookup, and the request fell through to the plugin
    // -- which decoded correctly but cannot see the runtime registry -- as
    // unknown_or_expired (#405). Doing it at extraction keeps ownership, dispatch
    // and the path-auth re-check (webhook-auth re-asserts endpoint.name ===
    // requestName) on one string; decoding later would let ownership say yes while
    // dispatch looked up something else.
    const subPath = decodeHookSubPath(url.pathname.slice(matchedPrefix.length).replace(/^\/+/, ""));
    if (onPublicPrefix && !isGatewayOwnedHookName(subPath, hooksConfig)) {
      return false;
    }

    if (url.searchParams.has("token")) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(
        `Hook token must be provided via Authorization: Bearer <token> or the ${HOOK_TOKEN_HEADER} header; query parameters are not allowed.`,
      );
      return true;
    }

    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Method Not Allowed");
      return true;
    }

    if (!subPath) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not Found");
      return true;
    }

    // Registry fall-through (Plan 04 slice 2.3b): agent/runtime-created endpoints
    // carry their OWN auth (path-as-secret / HMAC / per-endpoint bearer), so they
    // must NOT be gated by the shared hooks bearer below. Resolve by name first;
    // the wake/agent built-ins and config-source rows (which also have a
    // hooks.mappings entry) are intentionally left to the existing path.
    if (subPath !== "wake" && subPath !== "agent") {
      const lookup = lookupGatewayRegistryEndpoint(subPath);
      if (lookup?.kind === "active" && (lookup.endpoint.source === "agent" || lookup.endpoint.source === "runtime")) {
        return await handleRegistryEndpoint(req, res, lookup.endpoint, subPath, url, hooksConfig);
      }
      // Exists, but not callable: say which, instead of leaving the caller to read
      // the plugin's unknown_or_expired and conclude the endpoint never existed.
      if (lookup?.kind === "inactive") {
        if (lookup.endpointKind === "session_notice") {
          logHooks.warn(
            `evt=run-notice-post-failed endpointId=${lookup.endpointId ?? "unknown"} sessionKey=${lookup.sessionKey ?? "unknown"} ` +
              `status=${lookup.status} error=${JSON.stringify(lookup.error)}`,
          );
        }
        sendJson(res, lookup.status, {
          ok: false,
          error: lookup.error,
          reason: lookup.reason,
          ...(lookup.endpointKind === "session_notice" ? {} : { name: subPath }),
        });
        return true;
      }
    }

    const token = extractHookToken(req); // secret-scan-ok: reads the request auth header, not a literal secret
    const clientKey = resolveHookClientKey(req);
    if (!safeEqualSecret(token, hooksConfig.token)) {
      const throttle = hookAuthLimiter.check(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);
      if (!throttle.allowed) {
        const retryAfter = throttle.retryAfterMs > 0 ? Math.ceil(throttle.retryAfterMs / 1000) : 1;
        res.statusCode = 429;
        res.setHeader("Retry-After", String(retryAfter));
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Too Many Requests");
        logHooks.warn(`hook auth throttled for ${clientKey}; retry-after=${retryAfter}s`);
        return true;
      }
      hookAuthLimiter.recordFailure(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);
      res.statusCode = 401;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Unauthorized");
      return true;
    }
    hookAuthLimiter.reset(clientKey, AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH);

    const disabledConfigHook = findDisabledConfigHookEndpoint(subPath);
    if (disabledConfigHook) {
      sendJson(res, disabledConfigHook.status, {
        ok: false,
        error: disabledConfigHook.error,
        reason: disabledConfigHook.reason,
        name: subPath,
      });
      return true;
    }

    const body = await readJsonBody(req, hooksConfig.maxBodyBytes);
    if (!body.ok) {
      const status = body.error === "payload too large" ? 413 : body.error === "request body timeout" ? 408 : 400;
      sendJson(res, status, { ok: false, error: body.error });
      return true;
    }

    const payload = typeof body.value === "object" && body.value !== null ? body.value : {};
    const headers = normalizeHookHeaders(req);
    const idempotencyKey = resolveHookIdempotencyKey({
      payload: payload as Record<string, unknown>,
      headers,
    });
    const now = Date.now();

    if (subPath === "wake") {
      const normalized = normalizeWakePayload(payload as Record<string, unknown>);
      if (!normalized.ok) {
        sendJson(res, 400, { ok: false, error: normalized.error });
        return true;
      }
      dispatchWakeHook(normalized.value);
      recordEndpointFireByName("wake", { ok: true });
      sendJson(res, 200, { ok: true, mode: normalized.value.mode });
      return true;
    }

    if (subPath === "agent") {
      const normalized = normalizeAgentPayload(payload as Record<string, unknown>);
      if (!normalized.ok) {
        sendJson(res, 400, { ok: false, error: normalized.error });
        return true;
      }
      if (!isHookAgentAllowed(hooksConfig, normalized.value.agentId)) {
        sendJson(res, 400, { ok: false, error: getHookAgentPolicyError() });
        return true;
      }
      const sessionKey = resolveHookSessionKey({
        hooksConfig,
        source: "request",
        sessionKey: normalized.value.sessionKey,
      });
      if (!sessionKey.ok) {
        sendJson(res, 400, { ok: false, error: sessionKey.error });
        return true;
      }
      const targetAgentId = resolveHookTargetAgentId(hooksConfig, normalized.value.agentId);
      const replayKey = buildHookReplayCacheKey({
        pathKey: "agent",
        token,
        idempotencyKey,
        dispatchScope: {
          agentId: targetAgentId ?? null,
          sessionKey: normalized.value.sessionKey ?? hooksConfig.sessionPolicy.defaultSessionKey ?? null,
          message: normalized.value.message,
          name: normalized.value.name,
          wakeMode: normalized.value.wakeMode,
          deliver: normalized.value.deliver,
          channel: normalized.value.channel,
          to: normalized.value.to ?? null,
          model: normalized.value.model ?? null,
          thinking: normalized.value.thinking ?? null,
          timeoutSeconds: normalized.value.timeoutSeconds ?? null,
        },
      });
      const cachedRunId = resolveCachedHookRunId(replayKey, now);
      if (cachedRunId) {
        sendJson(res, 200, { ok: true, runId: cachedRunId });
        return true;
      }
      const normalizedDispatchSessionKey = normalizeHookDispatchSessionKey({
        sessionKey: sessionKey.value,
        targetAgentId,
      });
      recordEndpointFireByName("agent", { ok: true }, now);
      const runId = dispatchAgentHook({
        ...normalized.value,
        idempotencyKey,
        sessionKey: normalizedDispatchSessionKey,
        agentId: targetAgentId,
        externalContentSource: "webhook",
        endpointName: "agent",
        acceptedAtMs: now,
      });
      rememberHookRunId(replayKey, runId, now);
      sendJson(res, 200, { ok: true, runId });
      return true;
    }

    if (hooksConfig.mappings.length > 0) {
      try {
        const mapped = await applyHookMappings(hooksConfig.mappings, {
          payload: payload as Record<string, unknown>,
          headers,
          url,
          path: subPath,
        });
        if (mapped) {
          if (!mapped.ok) {
            sendJson(res, 400, { ok: false, error: mapped.error });
            return true;
          }
          if (mapped.action === null) {
            res.statusCode = 204;
            res.end();
            return true;
          }
          if (mapped.action.kind === "wake") {
            dispatchWakeHook({
              text: mapped.action.text,
              mode: mapped.action.mode,
            });
            recordEndpointFireByName(subPath, { ok: true });
            sendJson(res, 200, { ok: true, mode: mapped.action.mode });
            return true;
          }
          if (mapped.action.kind === "notify") {
            // Lightweight relay: deliver straight to a channel, no agent turn (G8).
            const replayKey = buildHookReplayCacheKey({
              pathKey: subPath || "mapping",
              token,
              idempotencyKey,
              dispatchScope: {
                kind: "notify",
                message: mapped.action.message,
                channel: mapped.action.channel ?? null,
                to: mapped.action.to ?? null,
                accountId: mapped.action.accountId ?? null,
              },
            });
            if (resolveCachedHookRunId(replayKey, now)) {
              sendJson(res, 200, { ok: true, delivered: true, deduped: true });
              return true;
            }
            const result = await dispatchNotifyHook({
              message: mapped.action.message,
              channel: mapped.action.channel,
              to: mapped.action.to,
              accountId: mapped.action.accountId,
            });
            if (!result.ok) {
              recordEndpointFireByName(subPath, { ok: false, error: result.error });
              sendJson(res, result.status, { ok: false, error: result.error });
              return true;
            }
            rememberHookRunId(replayKey, "notify", now);
            recordEndpointFireByName(subPath, { ok: true });
            sendJson(res, 200, { ok: true, delivered: true });
            return true;
          }
          const channel = resolveHookChannel(mapped.action.channel);
          if (!channel) {
            sendJson(res, 400, { ok: false, error: getHookChannelError() });
            return true;
          }
          if (!isHookAgentAllowed(hooksConfig, mapped.action.agentId)) {
            sendJson(res, 400, { ok: false, error: getHookAgentPolicyError() });
            return true;
          }
          const sessionKey = resolveHookSessionKey({
            hooksConfig,
            source: "mapping",
            sessionKey: mapped.action.sessionKey,
          });
          if (!sessionKey.ok) {
            sendJson(res, 400, { ok: false, error: sessionKey.error });
            return true;
          }
          const targetAgentId = resolveHookTargetAgentId(hooksConfig, mapped.action.agentId);
          const normalizedDispatchSessionKey = normalizeHookDispatchSessionKey({
            sessionKey: sessionKey.value,
            targetAgentId,
          });
          const replayKey = buildHookReplayCacheKey({
            pathKey: subPath || "mapping",
            token,
            idempotencyKey,
            dispatchScope: {
              agentId: targetAgentId ?? null,
              projectId: mapped.action.projectId ?? null,
              sessionKey: mapped.action.sessionKey ?? hooksConfig.sessionPolicy.defaultSessionKey ?? null,
              message: mapped.action.message,
              name: mapped.action.name ?? "Hook",
              wakeMode: mapped.action.wakeMode,
              deliver: resolveHookDeliver(mapped.action.deliver),
              channel,
              to: mapped.action.to ?? null,
              model: mapped.action.model ?? null,
              thinking: mapped.action.thinking ?? null,
              timeoutSeconds: mapped.action.timeoutSeconds ?? null,
            },
          });
          const cachedRunId = resolveCachedHookRunId(replayKey, now);
          if (cachedRunId) {
            sendJson(res, 200, { ok: true, runId: cachedRunId });
            return true;
          }
          const externalContentSource = resolveMappedHookExternalContentSource({
            subPath,
            payload: payload as Record<string, unknown>,
            sessionKey: sessionKey.value,
          });
          const hookSourceId =
            externalContentSource === "gmail" || isMailHookPayload(payload as Record<string, unknown>)
              ? undefined
              : mapped.mappingId;
          recordEndpointFireByName(subPath, { ok: true }, now);
          const runId = dispatchAgentHook({
            message: mapped.action.message,
            name: mapped.action.name ?? "Hook",
            idempotencyKey,
            agentId: targetAgentId,
            wakeMode: mapped.action.wakeMode,
            sessionKey: normalizedDispatchSessionKey,
            deliver: resolveHookDeliver(mapped.action.deliver),
            channel,
            to: mapped.action.to,
            model: mapped.action.model,
            thinking: mapped.action.thinking,
            timeoutSeconds: mapped.action.timeoutSeconds,
            allowUnsafeExternalContent: mapped.action.allowUnsafeExternalContent,
            externalContentSource,
            ...(isGmailHookAddress(subPath) ? { atGmailHook: true as const } : {}),
            ...(hookSourceId ? { hookSourceId } : {}),
            ...(mapped.action.projectId ? { projectId: mapped.action.projectId } : {}),
            endpointName: subPath,
            acceptedAtMs: now,
          });
          rememberHookRunId(replayKey, runId, now);
          sendJson(res, 200, { ok: true, runId });
          return true;
        }
      } catch (err) {
        logHooks.warn(`hook mapping failed: ${String(err)}`);
        sendJson(res, 500, { ok: false, error: "hook mapping failed" });
        return true;
      }
    }

    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Not Found");
    return true;
  };
}

export function createGatewayHttpServer(opts: {
  canvasHost: CanvasHostHandler | null;
  clients: Set<GatewayWsClient>;
  controlUiEnabled: boolean;
  controlUiBasePath: string;
  controlUiRoot?: ControlUiRootState;
  openAiChatCompletionsEnabled: boolean;
  openAiChatCompletionsConfig?: import("../config/types.gateway.js").GatewayHttpChatCompletionsConfig;
  openResponsesEnabled: boolean;
  openResponsesConfig?: import("../config/types.gateway.js").GatewayHttpResponsesConfig;
  /** Scoped-key OpenAI-compatible endpoint (`/proxy/openai/v1/*`). Default: true. */
  protocolProxyEnabled?: boolean;
  protocolProxyConfig?: import("../config/types.gateway.js").GatewayHttpProxyConfig;
  strictTransportSecurityHeader?: string;
  handlePlayerOneRequest?: PlayerOneHttpRequestHandler;
  handleConnectionRequest?: ConnectionRequestHandler;
  handleHooksRequest: HooksRequestHandler;
  handlePluginRequest?: PluginHttpRequestHandler;
  shouldEnforcePluginGatewayAuth?: (pathContext: PluginRoutePathContext) => boolean;
  resolvedAuth: ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
  getReadiness?: ReadinessChecker;
  tlsOptions?: TlsOptions;
}): HttpServer {
  const {
    canvasHost,
    clients,
    controlUiEnabled,
    controlUiBasePath,
    controlUiRoot,
    openAiChatCompletionsEnabled,
    openAiChatCompletionsConfig,
    openResponsesEnabled,
    openResponsesConfig,
    protocolProxyEnabled = true,
    protocolProxyConfig,
    strictTransportSecurityHeader,
    handlePlayerOneRequest,
    handleConnectionRequest,
    handleHooksRequest,
    handlePluginRequest,
    shouldEnforcePluginGatewayAuth,
    resolvedAuth,
    rateLimiter,
    getReadiness,
  } = opts;
  const httpServer: HttpServer = opts.tlsOptions
    ? createHttpsServer(opts.tlsOptions, (req, res) => {
        void handleRequest(req, res);
      })
    : createHttpServer((req, res) => {
        void handleRequest(req, res);
      });

  async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    setDefaultSecurityHeaders(res, {
      strictTransportSecurity: strictTransportSecurityHeader,
    });

    // Don't interfere with WebSocket upgrades; ws handles the 'upgrade' event.
    if ((req.headers.upgrade ?? "").toLowerCase() === "websocket") {
      return;
    }

    try {
      // Agent-made pages have a host of their own, and that
      // host answers those pages and nothing else: never the UI, whose
      // storage holds the device's signing key, and never the API.
      if (isContentHostRequest(req)) {
        await answerContentHostRequest(req, res);
        return;
      }
      // The router management UI has its own dedicated isolated origin
      // (A-1128-06 Step 4), distinct from both the UI origin and the content
      // origin: that host answers `/__router__/` and nothing else.
      if (isRouterHostRequest(req)) {
        await answerRouterHostRequest(req, res);
        return;
      }
      const initialRequestPath = new URL(req.url ?? "/", "http://localhost").pathname;
      const bearerToken = getBearerToken(req);
      // The /proxy/* protocol endpoints carry their own auth (scoped ek_ API
      // keys or the shared runtime bearer), so the elrc capability-path gate
      // must not reject them here; an elrc token presented there simply fails
      // the proxy's own auth check.
      const isProtocolProxyPath = initialRequestPath.startsWith("/proxy/");
      if (
        isLocalRuntimeGatewayCapabilityToken(bearerToken) &&
        !isProtocolProxyPath &&
        (!openAiChatCompletionsEnabled ||
          !resolveLocalRuntimeGatewayHttpOperation({
            method: req.method,
            pathname: initialRequestPath,
          }))
      ) {
        sendGatewayAuthFailure(res, { ok: false, reason: "unauthorized" });
        return;
      }

      // Player One authentication and warm-up health are core routes. Handle them
      // before loading runtime config so /health can still explain a failed
      // warm-up, and before plugins or the Control UI can claim /api paths.
      if (handlePlayerOneRequest && (await handlePlayerOneRequest(req, res))) {
        return;
      }
      const configSnapshot = loadConfig();
      const trustedProxies = configSnapshot.gateway?.trustedProxies ?? [];
      const allowRealIpFallback = configSnapshot.gateway?.allowRealIpFallback === true;
      const scopedCanvas = normalizeCanvasScopedUrl(req.url ?? "/");
      if (scopedCanvas.malformedScopedPath) {
        sendGatewayAuthFailure(res, { ok: false, reason: "unauthorized" });
        return;
      }
      if (scopedCanvas.rewrittenUrl) {
        req.url = scopedCanvas.rewrittenUrl;
      }
      const requestPath = new URL(req.url ?? "/", "http://localhost").pathname;
      const mattermostSlashCallbackPaths = resolveMattermostSlashCallbackPaths(configSnapshot);
      const pluginPathContext = handlePluginRequest ? resolvePluginRoutePathContext(requestPath) : null;
      const requestStages: GatewayHttpRequestStage[] = [
        ...(handleConnectionRequest
          ? [
              {
                name: "connections",
                run: () => handleConnectionRequest(req, res),
              },
            ]
          : []),
        {
          name: "hooks",
          run: () => handleHooksRequest(req, res),
        },
        {
          name: "browser-login",
          run: () => Promise.resolve(handleBrowserLoginHttpRequest(req, res)),
        },
        {
          name: "tools-invoke",
          run: () =>
            handleToolsInvokeHttpRequest(req, res, {
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        },
        {
          // The gateway's public key, read by the push relay without credentials.
          name: "push-gateway-key",
          run: () => Promise.resolve(handlePushGatewayKeyHttpRequest(req, res)),
        },
        {
          // The platform's nudge that this install's AI plans changed (A-1201-11).
          name: "player-one-plans",
          run: () =>
            handlePlayerOnePlansHttpRequest(req, res, {
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        },
        {
          name: "public-url",
          run: () =>
            handlePublicUrlHttpRequest(req, res, {
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        },
        {
          name: "sessions-kill",
          run: () =>
            handleSessionKillHttpRequest(req, res, {
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        },
        {
          name: "sessions-history",
          run: () =>
            handleSessionHistoryHttpRequest(req, res, {
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        },
        {
          name: "slack",
          run: () => handleSlackHttpRequest(req, res),
        },
      ];
      if (openResponsesEnabled) {
        requestStages.push({
          name: "openresponses",
          run: () =>
            handleOpenResponsesHttpRequest(req, res, {
              auth: resolvedAuth,
              config: openResponsesConfig,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        });
      }
      if (openAiChatCompletionsEnabled) {
        requestStages.push({
          name: "openai",
          run: () =>
            handleOpenAiHttpRequest(req, res, {
              auth: resolvedAuth,
              config: openAiChatCompletionsConfig,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        });
      }
      // #571. The listing belongs to whichever POST surface is on: a caller of
      // either one needs to know what it may send, and gating it on chat
      // completions alone would leave a responses-only instance without it.
      if (openAiChatCompletionsEnabled || openResponsesEnabled) {
        requestStages.push({
          name: "openai-models",
          run: () =>
            handleOpenAiModelsHttpRequest(req, res, {
              auth: resolvedAuth,
              cfg: configSnapshot,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
              allowAuthModeNone: false,
            }),
        });
      }
      if (protocolProxyEnabled) {
        requestStages.push({
          name: "protocol-proxy",
          run: () =>
            handleProtocolProxyHttpRequest(req, res, {
              auth: resolvedAuth,
              config: protocolProxyConfig,
              cfg: configSnapshot,
              trustedProxies,
              allowRealIpFallback,
              rateLimiter,
            }),
        });
      }
      if (canvasHost) {
        requestStages.push({
          name: "canvas-auth",
          run: async () => {
            if (!isCanvasPath(requestPath)) {
              return false;
            }
            const ok = await authorizeCanvasRequest({
              req,
              auth: resolvedAuth,
              trustedProxies,
              allowRealIpFallback,
              clients,
              canvasCapability: scopedCanvas.capability,
              malformedScopedPath: scopedCanvas.malformedScopedPath,
              rateLimiter,
            });
            if (!ok.ok) {
              sendGatewayAuthFailure(res, ok);
              return true;
            }
            return false;
          },
        });
        requestStages.push({
          name: "canvas-http",
          run: () => canvasHost.handleHttpRequest(req, res),
        });
      }
      // Plugin routes run before the Control UI SPA catch-all so explicitly
      // registered plugin endpoints stay reachable. Core built-in runtime
      // routes above still keep precedence on overlapping paths.
      requestStages.push(
        ...buildPluginRequestStages({
          req,
          res,
          requestPath,
          mattermostSlashCallbackPaths,
          pluginPathContext,
          handlePluginRequest,
          shouldEnforcePluginGatewayAuth,
          resolvedAuth,
          trustedProxies,
          allowRealIpFallback,
          rateLimiter,
        }),
      );

      // Probes answer here: after every stage that can legitimately claim one of
      // their paths, and before the Control UI, which cannot.
      //
      // A readiness probe is the one request whose latency is its answer --
      // kubectl fails it on a timeout and takes the pod out of service, which the
      // full shakedown on tenant-1a2b3c4e saw at six concurrent turns. Sitting last
      // meant a probe waited on the Control UI's asset resolution and its
      // filesystem reads before being answered, and that is the expensive part of
      // this walk. control-ui-routing.ts already excludes the four probe paths from
      // the SPA, so moving ahead of those two stages takes nothing from them.
      //
      // It goes no earlier than this, and the reason is a correction to an earlier
      // attempt that put it first. `handlePluginRequest` is an opaque handler, not
      // a table this code can consult, so the only way to learn whether a plugin
      // has mounted a route on a probe path is to offer it the path and see -- and
      // a plugin route mounted on `/healthz` must win, which
      // server.plugin-http-auth.test.ts pins from both the plain and the
      // root-mounted-Control-UI direction. The same reasoning covers every injected
      // handler ahead of the plugin stages: their claim on a path is theirs to make,
      // not this stage's to pre-empt.
      requestStages.push({
        name: "gateway-probes",
        run: () =>
          handleGatewayProbeRequest(
            req,
            res,
            requestPath,
            resolvedAuth,
            trustedProxies,
            allowRealIpFallback,
            getReadiness,
          ),
      });

      if (controlUiEnabled) {
        requestStages.push({
          name: "control-ui-avatar",
          run: () =>
            handleControlUiAvatarRequest(req, res, {
              basePath: controlUiBasePath,
              resolveAvatar: (agentId) => resolveAgentAvatar(agentId),
              // Read without sign-in, so a picture goes through the one guard every such route uses:
              // the 250 px derivative, decoded before it is sent, never the kept full-size file.
              serveLocalAvatar: serveAgentAvatarToOutside,
            }),
        });
        requestStages.push({
          name: "control-ui-http",
          run: () =>
            handleControlUiHttpRequest(req, res, {
              basePath: controlUiBasePath,
              config: configSnapshot,
              root: controlUiRoot,
            }),
        });
      }

      if (await runGatewayHttpRequestStages(requestStages)) {
        return;
      }

      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not Found");
    } catch {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Internal Server Error");
    }
  }

  return httpServer;
}

/**
 * Narrow HTTP listener used while deployments move the former sidecar ports
 * to the Node process. It intentionally exposes only Player One auth/health routes,
 * the unauthenticated `GET`/`HEAD /api/push/gateway-key` public-key route on the
 * public compatibility listener (`allowPushGatewayKey: true`), and plugin-owned
 * /internal compatibility routes on the internal listener — never the Control UI
 * or WebSocket endpoint.
 */
export function createPlayerOneCompatibilityHttpServer(opts: {
  handlePlayerOneRequest: PlayerOneHttpRequestHandler;
  handlePluginRequest?: PluginHttpRequestHandler;
  allowPushGatewayKey?: boolean;
  strictTransportSecurityHeader?: string;
}): HttpServer {
  const httpServer = createHttpServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    setDefaultSecurityHeaders(res, {
      strictTransportSecurity: opts.strictTransportSecurityHeader,
    });
    try {
      if (isLocalRuntimeGatewayCapabilityToken(getBearerToken(req))) {
        sendGatewayAuthFailure(res, { ok: false, reason: "unauthorized" });
        return;
      }
      if (await opts.handlePlayerOneRequest(req, res)) {
        return;
      }
      if (opts.allowPushGatewayKey && handlePushGatewayKeyHttpRequest(req, res)) {
        return;
      }
      const requestPath = new URL(req.url ?? "/", "http://localhost").pathname;
      if (
        requestPath.startsWith("/internal/") &&
        opts.handlePluginRequest &&
        (await opts.handlePluginRequest(req, res))
      ) {
        return;
      }
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not Found");
    } catch {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Internal Server Error");
    }
  }

  return httpServer;
}

export function attachGatewayUpgradeHandler(opts: {
  httpServer: HttpServer;
  wss: WebSocketServer;
  canvasHost: CanvasHostHandler | null;
  clients: Set<GatewayWsClient>;
  resolvedAuth: ResolvedGatewayAuth;
  /** Optional rate limiter for auth brute-force protection. */
  rateLimiter?: AuthRateLimiter;
}) {
  const { httpServer, wss, canvasHost, clients, resolvedAuth, rateLimiter } = opts;
  httpServer.on("upgrade", (req, socket, head) => {
    void (async () => {
      // The content host serves agent-made pages only, so it opens no socket.
      if (isContentHostRequest(req)) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      // The isolated router panel host serves `/__router__/` HTTP only, never WebSockets.
      if (isRouterHostRequest(req)) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const scopedCanvas = normalizeCanvasScopedUrl(req.url ?? "/");
      if (scopedCanvas.malformedScopedPath) {
        writeUpgradeAuthFailure(socket, { ok: false, reason: "unauthorized" });
        socket.destroy();
        return;
      }
      if (scopedCanvas.rewrittenUrl) {
        req.url = scopedCanvas.rewrittenUrl;
      }
      if (handleBrowserLoginUpgrade(req, socket, head)) {
        return;
      }
      if (canvasHost) {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === CANVAS_WS_PATH) {
          const configSnapshot = loadConfig();
          const trustedProxies = configSnapshot.gateway?.trustedProxies ?? [];
          const allowRealIpFallback = configSnapshot.gateway?.allowRealIpFallback === true;
          const ok = await authorizeCanvasRequest({
            req,
            auth: resolvedAuth,
            trustedProxies,
            allowRealIpFallback,
            clients,
            canvasCapability: scopedCanvas.capability,
            malformedScopedPath: scopedCanvas.malformedScopedPath,
            rateLimiter,
          });
          if (!ok.ok) {
            writeUpgradeAuthFailure(socket, ok);
            socket.destroy();
            return;
          }
        }
        if (canvasHost.handleUpgrade(req, socket, head)) {
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    })().catch(() => {
      socket.destroy();
    });
  });
}
