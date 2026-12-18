import type { IncomingMessage, ServerResponse } from "node:http";
import { API_KEY_TOKEN_PREFIX, type ApiKeyRecord, resolveApiKeyByToken, touchApiKeyUsage } from "./api-keys-store.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import {
  authorizeHttpGatewayConnect,
  isLocalDirectRequest,
  type GatewayAuthResult,
  type ResolvedGatewayAuth,
} from "./auth.js";
import { sendGatewayAuthFailure } from "./http-common.js";
import { getBearerToken } from "./http-utils.js";
import {
  authorizeLocalRuntimeGatewayHttpOperation,
  type LocalRuntimeGatewayCapabilityMetadata,
  type LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";
import type { OperatorScope } from "./method-scopes.js";

export type GatewayBearerAuthorization =
  /** `method` is how the caller signed in (`GatewayAuthResult.method`): the gateway's own token or password, an API key and so on. */
  | Readonly<{ kind: "gateway"; method?: GatewayAuthResult["method"] }>
  | Readonly<{ kind: "platform-caller"; actor: string }>;

export type GatewayRouteBearerAuthorization =
  | GatewayBearerAuthorization
  | Readonly<{
      kind: "local-runtime-capability";
      capability: LocalRuntimeGatewayCapabilityMetadata;
    }>
  /** A telephony provider's line key (api-keys scope `phone-line`); admitted only where the route opts in. */
  | Readonly<{ kind: "phone-line-key"; key: ApiKeyRecord }>;

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some(
    (name) => name === "forwarded" || name === "via" || name === "x-real-ip" || name.startsWith("x-forwarded-"),
  );
}

export async function authorizeGatewayBearerRequestResultOrReply(params: {
  req: IncomingMessage;
  res: ServerResponse;
  auth: ResolvedGatewayAuth;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
  allowAuthModeNone?: boolean;
  platformCallerScope?: OperatorScope;
  platformCallerRoute?: string;
}): Promise<GatewayBearerAuthorization | undefined> {
  if (params.auth.mode === "none" && params.allowAuthModeNone === false) {
    sendGatewayAuthFailure(params.res, { ok: false, reason: "unauthorized" });
    return undefined;
  }
  const token = getBearerToken(params.req);
  const authResult = await authorizeHttpGatewayConnect({
    auth: params.auth,
    connectAuth: token ? { token, password: token } : null,
    req: params.req,
    trustedProxies: params.trustedProxies,
    allowRealIpFallback: params.allowRealIpFallback,
    rateLimiter: params.rateLimiter,
    ...(params.platformCallerScope !== undefined ? { platformCallerScope: params.platformCallerScope } : {}),
    ...(params.platformCallerRoute !== undefined ? { platformCallerRoute: params.platformCallerRoute } : {}),
  });
  if (!authResult.ok) {
    sendGatewayAuthFailure(params.res, authResult);
    return undefined;
  }
  if (authResult.method === "platform-caller") {
    return Object.freeze({ kind: "platform-caller", actor: authResult.user ?? "" } as const);
  }
  return Object.freeze({ kind: "gateway", method: authResult.method } as const);
}

export async function authorizeGatewayBearerRequestOrReply(params: {
  req: IncomingMessage;
  res: ServerResponse;
  auth: ResolvedGatewayAuth;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
  allowAuthModeNone?: boolean;
  platformCallerScope?: OperatorScope;
  platformCallerRoute?: string;
}): Promise<boolean> {
  return (await authorizeGatewayBearerRequestResultOrReply(params)) !== undefined;
}

export async function authorizeGatewayRouteBearerRequestOrReply(params: {
  req: IncomingMessage;
  res: ServerResponse;
  auth: ResolvedGatewayAuth;
  localRuntimeOperation: LocalRuntimeGatewayHttpOperation;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
  rateLimiter?: AuthRateLimiter;
  allowAuthModeNone?: boolean;
  platformCallerScope?: OperatorScope;
  platformCallerRoute?: string;
  /**
   * Admit an `ek_` key carrying the `phone-line` scope as a line
   * (voice/telephony). Off by default: every other route keeps refusing
   * scoped keys, and a route that admits one must resolve the line itself
   * and run the turn non-owner, which only /v1/chat/completions does.
   */
  acceptPhoneLineKey?: boolean;
}): Promise<GatewayRouteBearerAuthorization | undefined> {
  const token = getBearerToken(params.req);
  const localRuntimeAuthorization = authorizeLocalRuntimeGatewayHttpOperation({
    token,
    operation: params.localRuntimeOperation,
    remoteAddress: params.req.socket?.remoteAddress,
    isDirectConnection: !hasForwardingHeaders(params.req) && isLocalDirectRequest(params.req, [], false),
  });
  if (localRuntimeAuthorization.kind === "authenticated") {
    return Object.freeze({
      kind: "local-runtime-capability",
      capability: localRuntimeAuthorization.capability,
    });
  }
  if (localRuntimeAuthorization.kind === "denied") {
    sendGatewayAuthFailure(params.res, { ok: false, reason: "unauthorized" });
    return undefined;
  }

  if (params.acceptPhoneLineKey && token?.startsWith(API_KEY_TOKEN_PREFIX)) {
    const key = resolveApiKeyByToken(token);
    if (key?.scopes.includes("phone-line")) {
      try {
        touchApiKeyUsage(key.id);
      } catch {
        // Metering never fails a request.
      }
      return Object.freeze({ kind: "phone-line-key", key } as const);
    }
    // Any other scoped key falls through and is refused as before.
  }

  return await authorizeGatewayBearerRequestResultOrReply(params);
}
