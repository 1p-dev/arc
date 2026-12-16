import type { IncomingMessage, ServerResponse } from "node:http";
import { isWireHeaderName } from "../canon/wire-headers.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { GatewayHttpProxyConfig } from "../config/types.gateway.js";
import { harnessSessionModelsOfKey } from "../seat-keys/harness-session-registry.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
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
import { handleProtocolProxyGoogleModelsRequest } from "./protocol-proxy-google-models.js";
import { type GeminiCall, parseGeminiCall } from "./protocol-proxy-google-wire.js";
import { handleProtocolProxyGoogleRequest } from "./protocol-proxy-google.js";
import { sendProtocolError } from "./protocol-proxy-http-errors.js";
import {
  handleProtocolProxyChatRequest,
  handleProtocolProxyModelsRequest,
  handleProtocolProxyResponsesRequest,
} from "./protocol-proxy-openai.js";
import { profilePathRefusal, splitProfilePath } from "./protocol-proxy-profile-path.js";
import { keyMayCallSurface } from "./protocol-proxy-surface-callers.js";
import { handleProtocolProxyUsageRequest, PROXY_USAGE_PATH } from "./protocol-proxy-usage.js";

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
  // Each wire's own key header: Gemini's SDK sends its key in `x-goog-api-key`, the others in `x-api-key`.
  const headerKey = getHeader(req, params.wire === "google" ? "x-goog-api-key" : "x-api-key")?.trim();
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
  const fullPath = new URL(req.url ?? "/", "http://localhost").pathname;
  if (fullPath === PROXY_USAGE_PATH) {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendProtocolError(res, 405, "Method Not Allowed");
      return true;
    }
    const authorization = await authorizeProtocolProxyRequestOrReply({
      req,
      res,
      auth: opts.auth,
      acceptApiKey: opts.acceptApiKey, // secret-scan-ok: a predicate over key ids, not a key
      wire: "openai",
      trustedProxies: opts.trustedProxies,
      allowRealIpFallback: opts.allowRealIpFallback,
      rateLimiter: opts.rateLimiter,
    });
    if (!authorization) {
      return true;
    }
    if (readSeatKeyRow(authorization.apiKeyId)) {
      sendProtocolError(res, 403, "Seat keys cannot read pool usage.");
      return true;
    }
    const internalHeader = Object.keys(req.headers).find((name) => isWireHeaderName(name));
    if (internalHeader) {
      sendProtocolError(res, 400, "Internal Player One routing headers are not accepted.");
      return true;
    }
    await handleProtocolProxyUsageRequest(res, { apiKeyId: authorization.apiKeyId });
    return true;
  }

  const endpoint: ProtocolProxyEndpoint | undefined = PROTOCOL_PROXY_ENDPOINTS.find((entry) =>
    fullPath.startsWith(`${entry.basePath}/`),
  );
  if (!endpoint) {
    return false;
  }

  // A routing profile named in the address (`<base>/p/<profile>/<route>`) is held to the caller's key below.
  const split = splitProfilePath(endpoint.basePath, fullPath);
  const pathname = "unknown" in split ? fullPath : split.pathname;
  const profile = "unknown" in split ? undefined : split.profile;
  const gemini: GeminiCall | undefined =
    "unknown" in split || endpoint.wire !== "google" ? undefined : parseGeminiCall(endpoint.modelsPath, pathname);
  const route = "unknown" in split ? undefined : gemini ? "gemini" : routeForPath(endpoint, pathname);
  const { wire } = endpoint;
  if (!route) {
    sendProtocolError(res, 404, `Unknown ${endpoint.label} endpoint path "${fullPath}".`, { wire });
    return true;
  }

  const expectedMethod = route === "models" ? "GET" : "POST";
  if (req.method !== expectedMethod) {
    res.setHeader("Allow", expectedMethod);
    sendProtocolError(res, 405, "Method Not Allowed", { wire });
    return true;
  }

  // An endpoint that names its callers takes only those, on whichever listener it is reached.
  const listenerAccepts = opts.acceptApiKey;
  const admits = endpoint.callers
    ? (apiKeyId: string) => (listenerAccepts?.(apiKeyId) ?? true) && keyMayCallSurface(endpoint, apiKeyId)
    : listenerAccepts;
  const authorization = await authorizeProtocolProxyRequestOrReply({
    req,
    res,
    auth: opts.auth,
    acceptApiKey: admits, // secret-scan-ok: a predicate over key ids, not a key
    wire,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authorization) {
    return true;
  }
  if (profile !== undefined) {
    const refused = profilePathRefusal(profile, harnessSessionModelsOfKey(authorization.apiKeyId)?.profile);
    if (refused) {
      sendProtocolError(res, 403, refused, { wire });
      return true;
    }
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
      } else if (wire === "google") {
        await handleProtocolProxyGoogleModelsRequest(res, { cfg: opts.cfg, apiKey });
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
    case "gemini":
      if (gemini) {
        const alt = new URL(req.url ?? "/", "http://localhost").searchParams.get("alt");
        await handleProtocolProxyGoogleRequest(req, res, { ...rawOptions, call: gemini, alt });
      }
      return true;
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

type ProtocolProxyRoute = "completions" | "responses" | "messages" | "count_tokens" | "models" | "gemini";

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
