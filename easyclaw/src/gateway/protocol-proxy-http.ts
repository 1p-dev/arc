import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveOpenClawAgentDir } from "../agents/agent-paths.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { hasAuthForProvider } from "../agents/tools/model-config.helpers.js";
import type { OpenClawConfig } from "../config/config.js";
import type { GatewayHttpProxyConfig } from "../config/types.gateway.js";
import {
  API_KEY_TOKEN_PREFIX,
  resolveApiKeyByToken,
  touchApiKeyUsage,
  type ApiKeyRecord,
} from "./api-keys-store.js";
import { AUTH_RATE_LIMIT_SCOPE_API_KEY, type AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { sendJson } from "./http-common.js";
import { getBearerToken, getHeader } from "./http-utils.js";
import { resolveRequestClientIp } from "./net.js";
import { handleOpenAiHttpRequest } from "./openai-http.js";
import {
  PROTOCOL_PROXY_ENDPOINTS,
  type ProtocolProxyEndpoint,
} from "./protocol-proxy-endpoints.js";

// Scoped authentication and discovery wrapper around the shared Pi-backed
// OpenAI-compatible completion engine. The public wire format is always
// OpenAI-compatible; a qualified provider/model selects the runtime model and
// Pi owns the provider's native transport behind that boundary.

type ProtocolProxyHttpOptions = {
  auth: ResolvedGatewayAuth;
  config?: GatewayHttpProxyConfig;
  cfg?: OpenClawConfig;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
};

const DEFAULT_PROXY_MAX_BODY_BYTES = 20 * 1024 * 1024;

function openAiErrorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 401:
    case 405:
    case 413:
      return "invalid_request_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 429:
      return "rate_limit_error";
    case 503:
      return "overloaded_error";
    default:
      return "api_error";
  }
}

function sendProtocolError(
  res: ServerResponse,
  status: number,
  message: string,
  opts?: { retryAfterMs?: number },
): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (opts?.retryAfterMs && opts.retryAfterMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(opts.retryAfterMs / 1000)));
  }
  sendJson(res, status, {
    error: { message, type: openAiErrorTypeForStatus(status) },
  });
}

type ProtocolProxyAuthorization =
  | Readonly<{ kind: "api-key"; record: ApiKeyRecord }>
  | Readonly<{ kind: "gateway" }>;

async function authorizeProtocolProxyRequestOrReply(params: {
  req: IncomingMessage;
  res: ServerResponse;
  auth: ResolvedGatewayAuth;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
}): Promise<ProtocolProxyAuthorization | undefined> {
  const { req, res, rateLimiter } = params;
  const bearer = getBearerToken(req);
  const headerKey = getHeader(req, "x-api-key")?.trim();
  const presented = bearer ?? (headerKey || undefined);
  const clientIp =
    resolveRequestClientIp(req, params.trustedProxies, params.allowRealIpFallback === true) ??
    req.socket?.remoteAddress;

  if (presented?.startsWith(API_KEY_TOKEN_PREFIX)) {
    const rlCheck = rateLimiter?.check(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
    if (rlCheck && !rlCheck.allowed) {
      sendProtocolError(res, 429, "Too many failed authentication attempts.", {
        retryAfterMs: rlCheck.retryAfterMs,
      });
      return undefined;
    }
    const record = resolveApiKeyByToken(presented);
    if (record && record.scopes.includes("completions")) {
      rateLimiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
      return { kind: "api-key", record };
    }
    rateLimiter?.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
    sendProtocolError(res, 401, "Invalid or expired API key.");
    return undefined;
  }

  const authResult = await authorizeHttpGatewayConnect({
    auth: params.auth,
    connectAuth: presented ? { token: presented, password: presented } : null,
    req,
    trustedProxies: params.trustedProxies,
    allowRealIpFallback: params.allowRealIpFallback,
    rateLimiter,
  });
  if (!authResult.ok) {
    if (authResult.rateLimited) {
      sendProtocolError(res, 429, "Too many failed authentication attempts.", {
        retryAfterMs: authResult.retryAfterMs,
      });
      return undefined;
    }
    sendProtocolError(res, 401, "Unauthorized.");
    return undefined;
  }
  return { kind: "gateway" };
}

function touchApiKeyUsageBestEffort(record: ApiKeyRecord): void {
  try {
    touchApiKeyUsage(record.id);
  } catch {
    // Metering must not fail a completion request.
  }
}

async function handleModelsRequest(params: {
  res: ServerResponse;
  cfg?: OpenClawConfig;
}): Promise<void> {
  const catalogue = await loadModelCatalog({ config: params.cfg });
  const agentDir = resolveOpenClawAgentDir();
  const authByProvider = new Map<string, boolean>();
  const eligible = catalogue.filter((model) => {
    let hasAuth = authByProvider.get(model.provider);
    if (hasAuth === undefined) {
      hasAuth = hasAuthForProvider({ provider: model.provider, agentDir });
      authByProvider.set(model.provider, hasAuth);
    }
    return hasAuth;
  });
  sendJson(params.res, 200, {
    object: "list",
    data: eligible.map((model) => ({
      id: `${model.provider}/${model.id}`,
      object: "model",
      created: model.releasedAt ? Math.max(0, Math.floor(Date.parse(model.releasedAt) / 1000)) : 0,
      owned_by: model.provider,
    })),
  });
}

export async function handleProtocolProxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ProtocolProxyHttpOptions,
): Promise<boolean> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const endpoint: ProtocolProxyEndpoint | undefined = PROTOCOL_PROXY_ENDPOINTS.find((entry) =>
    pathname.startsWith(`${entry.basePath}/`),
  );
  if (!endpoint) {
    return false;
  }

  const isCompletions = pathname === endpoint.completionsPath;
  const isModels = pathname === endpoint.modelsPath;
  if (!isCompletions && !isModels) {
    sendProtocolError(res, 404, `Unknown ${endpoint.label} endpoint path "${pathname}".`);
    return true;
  }

  const expectedMethod = isCompletions ? "POST" : "GET";
  if (req.method !== expectedMethod) {
    res.setHeader("Allow", expectedMethod);
    sendProtocolError(res, 405, "Method Not Allowed");
    return true;
  }

  const authorization = await authorizeProtocolProxyRequestOrReply({
    req,
    res,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authorization) {
    return true;
  }
  if (authorization.kind === "api-key") {
    touchApiKeyUsageBestEffort(authorization.record);
  }

  if (isModels) {
    await handleModelsRequest({ res, cfg: opts.cfg });
    return true;
  }

  const originalUrl = req.url;
  req.url = "/v1/chat/completions";
  try {
    await handleOpenAiHttpRequest(req, res, {
      auth: opts.auth,
      maxBodyBytes: opts.config?.maxBodyBytes ?? DEFAULT_PROXY_MAX_BODY_BYTES,
      preauthorized: true,
      forceProxyMode: true,
      scopedExternalRequest: true,
    });
  } finally {
    req.url = originalUrl;
  }
  return true;
}
