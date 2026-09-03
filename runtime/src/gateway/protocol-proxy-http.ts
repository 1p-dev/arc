import type { IncomingMessage, ServerResponse } from "node:http";
import { isWireHeaderName } from "../canon/wire-headers.js";
import type { EasyConfig } from "../config/config.js";
import type { GatewayHttpProxyConfig } from "../config/types.gateway.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { sendJson } from "./http-common.js";
import { getBearerToken, getHeader } from "./http-utils.js";
import {
  PROTOCOL_PROXY_ENDPOINTS,
  type ProtocolProxyEndpoint,
} from "./protocol-proxy-endpoints.js";
import {
  handleProtocolProxyChatRequest,
  handleProtocolProxyModelsRequest,
  handleProtocolProxyResponsesRequest,
} from "./protocol-proxy-openai.js";

// Public raw-inference boundary. Scoped authentication stays here; model
// transport is handled directly by immutable Pi adapters, never by an Easy
// agent, session, workspace, plugin, router, or server-side tool loop.

type ProtocolProxyHttpOptions = {
  auth: ResolvedGatewayAuth;
  config?: GatewayHttpProxyConfig;
  cfg?: EasyConfig;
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

type ProtocolProxyAuthorization = Readonly<{
  apiKeyId: string;
  apiKeyName: string;
  apiKeyStorePreview: boolean;
}>;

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
  const authResult = await authorizeHttpGatewayConnect({
    auth: params.auth,
    connectAuth: presented ? { token: presented, password: presented } : null,
    req,
    trustedProxies: params.trustedProxies,
    allowRealIpFallback: params.allowRealIpFallback,
    rateLimiter,
    requiredApiKeyScope: "completions",
    allowGatewayAuth: false,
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
  if (authResult.method !== "api-key" || !authResult.apiKeyId) {
    sendProtocolError(res, 401, "Unauthorized.");
    return undefined;
  }
  return {
    apiKeyId: authResult.apiKeyId,
    apiKeyName: authResult.apiKeyName ?? authResult.apiKeyId,
    apiKeyStorePreview: authResult.apiKeyStorePreview !== false,
  };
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
  const isResponses = pathname === endpoint.responsesPath;
  const isModels = pathname === endpoint.modelsPath;
  if (!isCompletions && !isResponses && !isModels) {
    sendProtocolError(res, 404, `Unknown ${endpoint.label} endpoint path "${pathname}".`);
    return true;
  }

  const expectedMethod = isCompletions || isResponses ? "POST" : "GET";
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
  // Both spellings, from `canon/wire-headers`: an Easy twin that slipped past
  // this refusal would be a way to inject internal routing from outside.
  const internalHeader = Object.keys(req.headers).find((name) => isWireHeaderName(name));
  if (internalHeader) {
    sendProtocolError(res, 400, "Internal Easy routing headers are not accepted.");
    return true;
  }

  if (isModels) {
    try {
      await handleProtocolProxyModelsRequest(res, { cfg: opts.cfg });
    } catch {
      sendProtocolError(res, 503, "Model catalogue is temporarily unavailable.");
    }
    return true;
  }

  const rawOptions = {
    cfg: opts.cfg,
    maxBodyBytes: opts.config?.maxBodyBytes ?? DEFAULT_PROXY_MAX_BODY_BYTES,
    // Spend through this endpoint is attributable to the resolving key, and is
    // recorded against it once the call completes (#427).
    apiKey: {
      id: authorization.apiKeyId,
      name: authorization.apiKeyName,
      storePreview: authorization.apiKeyStorePreview,
    },
  };
  if (isResponses) {
    await handleProtocolProxyResponsesRequest(req, res, rawOptions);
  } else {
    await handleProtocolProxyChatRequest(req, res, rawOptions);
  }
  return true;
}
