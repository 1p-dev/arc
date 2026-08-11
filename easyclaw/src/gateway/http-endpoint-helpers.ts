import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import {
  authorizeGatewayBearerRequestOrReply,
  authorizeGatewayRouteBearerRequestOrReply,
} from "./http-auth-helpers.js";
import { readJsonBodyOrError, sendMethodNotAllowed } from "./http-common.js";
import type {
  LocalRuntimeGatewayCapabilityMetadata,
  LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";

export async function handleGatewayPostJsonEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    pathname: string;
    auth: ResolvedGatewayAuth;
    maxBodyBytes: number;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
    localRuntimeOperation?: LocalRuntimeGatewayHttpOperation;
    allowAuthModeNone?: boolean;
  },
): Promise<
  | false
  | { body: unknown; localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata }
  | undefined
> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== opts.pathname) {
    return false;
  }

  if (req.method !== "POST") {
    sendMethodNotAllowed(res);
    return undefined;
  }

  let localRuntimeCapability: LocalRuntimeGatewayCapabilityMetadata | undefined;
  if (opts.localRuntimeOperation) {
    const authorization = await authorizeGatewayRouteBearerRequestOrReply({
      req,
      res,
      auth: opts.auth,
      localRuntimeOperation: opts.localRuntimeOperation,
      trustedProxies: opts.trustedProxies,
      allowRealIpFallback: opts.allowRealIpFallback,
      rateLimiter: opts.rateLimiter,
      allowAuthModeNone: opts.allowAuthModeNone,
    });
    if (!authorization) {
      return undefined;
    }
    if (authorization.kind === "local-runtime-capability") {
      localRuntimeCapability = authorization.capability;
    }
  } else {
    const authorized = await authorizeGatewayBearerRequestOrReply({
      req,
      res,
      auth: opts.auth,
      trustedProxies: opts.trustedProxies,
      allowRealIpFallback: opts.allowRealIpFallback,
      rateLimiter: opts.rateLimiter,
      allowAuthModeNone: opts.allowAuthModeNone,
    });
    if (!authorized) {
      return undefined;
    }
  }

  const body = await readJsonBodyOrError(req, res, opts.maxBodyBytes);
  if (body === undefined) {
    return undefined;
  }

  return localRuntimeCapability ? { body, localRuntimeCapability } : { body };
}
