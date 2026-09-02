import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import {
  authorizeHttpGatewayConnect,
  isLocalDirectRequest,
  type ResolvedGatewayAuth,
} from "./auth.js";
import { sendGatewayAuthFailure } from "./http-common.js";
import { getBearerToken } from "./http-utils.js";
import {
  authorizeLocalRuntimeGatewayHttpOperation,
  type LocalRuntimeGatewayCapabilityMetadata,
  type LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";

export type GatewayRouteBearerAuthorization =
  | Readonly<{ kind: "gateway" }>
  | Readonly<{
      kind: "local-runtime-capability";
      capability: LocalRuntimeGatewayCapabilityMetadata;
    }>;

const GATEWAY_BEARER_AUTHORIZATION = Object.freeze({ kind: "gateway" } as const);

function hasForwardingHeaders(req: IncomingMessage): boolean {
  return Object.keys(req.headers).some(
    (name) =>
      name === "forwarded" ||
      name === "via" ||
      name === "x-real-ip" ||
      name.startsWith("x-forwarded-"),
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
}): Promise<GatewayRouteBearerAuthorization | undefined> {
  const token = getBearerToken(params.req);
  const localRuntimeAuthorization = authorizeLocalRuntimeGatewayHttpOperation({
    token,
    operation: params.localRuntimeOperation,
    remoteAddress: params.req.socket?.remoteAddress,
    isDirectConnection:
      !hasForwardingHeaders(params.req) && isLocalDirectRequest(params.req, [], false),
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

  const gatewayAuthorized = await authorizeGatewayBearerRequestOrReply(params);
  return gatewayAuthorized ? GATEWAY_BEARER_AUTHORIZATION : undefined;
}
