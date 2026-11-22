import type { IncomingMessage, ServerResponse } from "node:http";
import { isWireHeaderName } from "../canon/wire-headers.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { GatewayHttpProxyConfig } from "../config/types.gateway.js";
import { anthropicErrorBody } from "./anthropic-wire.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { sendJson } from "./http-common.js";
import { getBearerToken, getHeader } from "./http-utils.js";
import {
  handleProtocolProxyAnthropicCountTokensRequest,
  handleProtocolProxyAnthropicForwardRequest,
} from "./protocol-proxy-anthropic-strict.js";
import {
  handleProtocolProxyAnthropicCountTokensUnsupported,
  handleProtocolProxyAnthropicMessagesRequest,
  handleProtocolProxyAnthropicModelsRequest,
} from "./protocol-proxy-anthropic.js";
import {
  PROTOCOL_PROXY_ENDPOINTS,
  type ProtocolProxyEndpoint,
  type ProtocolProxyWire,
} from "./protocol-proxy-endpoints.js";
import {
  handleProtocolProxyChatRequest,
  handleProtocolProxyModelsRequest,
  handleProtocolProxyResponsesRequest,
} from "./protocol-proxy-openai.js";

// Public raw-inference boundary. Scoped authentication stays here; model
// transport is handled directly by immutable Pi adapters, never by a Player One
// agent, session, workspace, plugin, router, or server-side tool loop.

export type ProtocolProxyHttpOptions = {
  /** The gateway's own credential; never accepted here (`allowGatewayAuth: false`), so a key-only listener passes none. */
  auth?: ResolvedGatewayAuth;
  config?: GatewayHttpProxyConfig;
  cfg?: PlayerOneConfig;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
  /**
   * Which authenticated keys this listener serves, when not every key: the
   * seat listener (`seat-listener.ts`) serves seat keys only. Set in code by
   * the listener that calls this, never from anything in a request.
   */
  acceptApiKey?: (apiKeyId: string) => boolean;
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

/**
 * A wrapper-level failure, in the protocol the caller speaks.
 *
 * A caller that reached the wrong path, or presented no key, has not got far
 * enough for a handler to answer, so the shaping happens here -- and it must
 * follow the endpoint, because an Anthropic client parsing an OpenAI error
 * envelope sees an unrecognised body and reports nothing useful. `wire` is
 * absent only before an endpoint has been matched at all.
 */
function sendProtocolError(
  res: ServerResponse,
  status: number,
  message: string,
  opts?: { retryAfterMs?: number; wire?: ProtocolProxyWire },
): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (opts?.retryAfterMs && opts.retryAfterMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(opts.retryAfterMs / 1000)));
  }
  if (opts?.wire === "anthropic") {
    sendJson(res, status, anthropicErrorBody(status, message));
    return;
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
  auth?: ResolvedGatewayAuth;
  acceptApiKey?: (apiKeyId: string) => boolean;
  wire: ProtocolProxyWire;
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
    // In the key check itself, so a refused key counts as a failure and is not metered as a use.
    acceptApiKey: params.acceptApiKey, // secret-scan-ok: a predicate over key ids, not a key
  });
  if (!authResult.ok) {
    if (authResult.rateLimited) {
      sendProtocolError(res, 429, "Too many failed authentication attempts.", {
        retryAfterMs: authResult.retryAfterMs,
        wire: params.wire,
      });
      return undefined;
    }
    sendProtocolError(res, 401, "Unauthorized.", { wire: params.wire });
    return undefined;
  }
  if (authResult.method !== "api-key" || !authResult.apiKeyId) {
    sendProtocolError(res, 401, "Unauthorized.", { wire: params.wire });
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

  const route = routeForPath(endpoint, pathname);
  const { wire } = endpoint;
  if (!route) {
    sendProtocolError(res, 404, `Unknown ${endpoint.label} endpoint path "${pathname}".`, { wire });
    return true;
  }

  const expectedMethod = route === "models" ? "GET" : "POST";
  if (req.method !== expectedMethod) {
    res.setHeader("Allow", expectedMethod);
    sendProtocolError(res, 405, "Method Not Allowed", { wire });
    return true;
  }

  const authorization = await authorizeProtocolProxyRequestOrReply({
    req,
    res,
    auth: opts.auth,
    acceptApiKey: opts.acceptApiKey, // secret-scan-ok: a predicate over key ids, not a key
    wire,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authorization) {
    return true;
  }
  // Every spelling, from `canon/wire-headers`: the readers fall back to the old
  // prefixes, so an `x-easy-` or `x-openclaw-` twin that slipped past this
  // refusal would be a way to inject internal routing from outside.
  const internalHeader = Object.keys(req.headers).find((name) => isWireHeaderName(name));
  if (internalHeader) {
    sendProtocolError(res, 400, "Internal Player One routing headers are not accepted.", { wire });
    return true;
  }

  if (route === "models") {
    try {
      // The calling key: a harness session's is listed the providers kept to harnesses.
      const apiKey = { id: authorization.apiKeyId };
      if (wire === "anthropic") {
        await handleProtocolProxyAnthropicModelsRequest(res, { cfg: opts.cfg, endpoint, apiKey });
      } else {
        await handleProtocolProxyModelsRequest(res, { cfg: opts.cfg, apiKey });
      }
    } catch {
      sendProtocolError(res, 503, "Model catalogue is temporarily unavailable.", { wire });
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
  switch (route) {
    case "responses":
      await handleProtocolProxyResponsesRequest(req, res, rawOptions);
      return true;
    case "completions":
      await handleProtocolProxyChatRequest(req, res, rawOptions);
      return true;
    case "messages":
      if (endpoint.translate) {
        await handleProtocolProxyAnthropicMessagesRequest(req, res, rawOptions);
      } else {
        await handleProtocolProxyAnthropicForwardRequest(req, res, rawOptions);
      }
      return true;
    case "count_tokens":
      if (endpoint.translate) {
        handleProtocolProxyAnthropicCountTokensUnsupported(res);
      } else {
        await handleProtocolProxyAnthropicCountTokensRequest(req, res, rawOptions);
      }
      return true;
  }
}

type ProtocolProxyRoute = "completions" | "responses" | "messages" | "count_tokens" | "models";

/**
 * Which of an endpoint's routes a path is, if any.
 *
 * Keyed on the descriptor's own paths rather than on a suffix, so an endpoint
 * that does not declare a route simply does not have it: the strict and
 * translating Anthropic endpoints differ only in what their descriptors say.
 */
function routeForPath(endpoint: ProtocolProxyEndpoint, pathname: string): ProtocolProxyRoute | undefined {
  if (pathname === endpoint.modelsPath) {
    return "models";
  }
  if (pathname === endpoint.completionsPath) {
    return "completions";
  }
  if (pathname === endpoint.responsesPath) {
    return "responses";
  }
  if (pathname === endpoint.messagesPath) {
    return "messages";
  }
  if (pathname === endpoint.countTokensPath) {
    return "count_tokens";
  }
  return undefined;
}
