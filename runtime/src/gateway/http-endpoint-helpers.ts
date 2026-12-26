import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiKeyRecord } from "./api-keys-store.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import {
  type GatewayBearerAuthorization,
  authorizeGatewayBearerRequestOrReply,
  authorizeGatewayBearerRequestResultOrReply,
  authorizeGatewayRouteBearerRequestOrReply,
} from "./http-auth-helpers.js";
import { readJsonBodyOrError, sendMethodNotAllowed } from "./http-common.js";
import type {
  LocalRuntimeGatewayCapabilityMetadata,
  LocalRuntimeGatewayHttpOperation,
} from "./local-runtime-capability.js";
import type { OperatorScope } from "./method-scopes.js";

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
    platformCallerScope?: OperatorScope;
    platformCallerRoute?: string;
    /** See authorizeGatewayRouteBearerRequestOrReply: admit a phone-line key on this route. */
    acceptPhoneLineKey?: boolean;
  },
): Promise<
  | false
  | {
      body: unknown;
      localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata;
      phoneLineKey?: ApiKeyRecord;
      platformCaller?: Readonly<{ actor: string }>;
      /** The caller signed in with the gateway's own shared token or password, not a key, a proxy or no auth. */
      gatewaySecret?: true;
      apiKey?: ApiKeyRecord;
    }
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
  let phoneLineKey: ApiKeyRecord | undefined;
  let platformCaller: Readonly<{ actor: string }> | undefined;
  let gatewaySecret = false;
  let apiKey: ApiKeyRecord | undefined;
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
      acceptPhoneLineKey: opts.acceptPhoneLineKey,
      ...(opts.platformCallerScope !== undefined ? { platformCallerScope: opts.platformCallerScope } : {}),
      ...(opts.platformCallerRoute !== undefined ? { platformCallerRoute: opts.platformCallerRoute } : {}),
    });
    if (!authorization) {
      return undefined;
    }
    if (authorization.kind === "local-runtime-capability") {
      localRuntimeCapability = authorization.capability;
    } else if (authorization.kind === "phone-line-key") {
      phoneLineKey = authorization.key;
    } else if (authorization.kind === "platform-caller") {
      platformCaller = Object.freeze({ actor: authorization.actor });
    } else if (authorization.kind === "gateway") {
      gatewaySecret = isGatewaySecretAuthorization(authorization);
      apiKey = authorization.apiKey;
    }
  } else if (opts.platformCallerScope !== undefined) {
    const authorization = await authorizeGatewayBearerRequestResultOrReply({
      req,
      res,
      auth: opts.auth,
      trustedProxies: opts.trustedProxies,
      allowRealIpFallback: opts.allowRealIpFallback,
      rateLimiter: opts.rateLimiter,
      allowAuthModeNone: opts.allowAuthModeNone,
      platformCallerScope: opts.platformCallerScope,
      ...(opts.platformCallerRoute !== undefined ? { platformCallerRoute: opts.platformCallerRoute } : {}),
    });
    if (!authorization) {
      return undefined;
    }
    if (authorization.kind === "platform-caller") {
      platformCaller = Object.freeze({ actor: authorization.actor });
    } else {
      gatewaySecret = isGatewaySecretAuthorization(authorization);
      apiKey = authorization.apiKey;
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

  return {
    body,
    ...(localRuntimeCapability ? { localRuntimeCapability } : {}),
    ...(phoneLineKey ? { phoneLineKey } : {}),
    ...(platformCaller ? { platformCaller } : {}),
    ...(gatewaySecret ? { gatewaySecret: true as const } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function isGatewaySecretAuthorization(authorization: GatewayBearerAuthorization): boolean {
  return authorization.kind === "gateway" && (authorization.method === "token" || authorization.method === "password");
}
