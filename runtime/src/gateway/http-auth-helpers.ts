import type { IncomingMessage, ServerResponse } from "node:http";
import { API_KEY_TOKEN_PREFIX, type ApiKeyRecord, resolveApiKeyByToken, touchApiKeyUsage } from "./api-keys-store.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, isLocalDirectRequest, type ResolvedGatewayAuth } from "./auth.js";
import { sendGatewayAuthFailure } from "./http-common.js";
import { getBearerToken } from "./http-utils.js";
import {
  authorizeLocalRuntimeGatewayHttpOperation,
  type LocalRuntimeGatewayCapabilityMetadata,
  type LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";
import type { OperatorScope } from "./method-scopes.js";

export type GatewayRouteBearerAuthorization =
  | Readonly<{ kind: "gateway" }>
  | Readonly<{
      kind: "local-runtime-capability";
      capability: LocalRuntimeGatewayCapabilityMetadata;
    }>
  /** A telephony provider's line key (api-keys scope `phone-line`); admitted only where the route opts in. */
  | Readonly<{ kind: "phone-line-key"; key: ApiKeyRecord }>;

const GATEWAY_BEARER_AUTHORIZATION = Object.freeze({ kind: "gateway" } as const);

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some(
    (name) => name === "forwarded" || name === "via" || name === "x-real-ip" || name.startsWith("x-forwarded-"),
  );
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
  if (params.auth.mode === "none" && params.allowAuthModeNone === false) {
    sendGatewayAuthFailure(params.res, { ok: false, reason: "unauthorized" });
    return false;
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
    return false;
  }
  return true;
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

  const gatewayAuthorized = await authorizeGatewayBearerRequestOrReply(params);
  return gatewayAuthorized ? GATEWAY_BEARER_AUTHORIZATION : undefined;
}
