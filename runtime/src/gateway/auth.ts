import type { IncomingMessage } from "node:http";
import type { ApiKeyScope } from "../canon/api-key-scopes.js";
import type { GatewayAuthConfig, GatewayTailscaleMode, GatewayTrustedProxyConfig } from "../config/config.js";
import { resolveSecretInputRef } from "../config/types.secrets.js";
import { readTailscaleWhoisIdentity, type TailscaleWhoisIdentity } from "../infra/tailscale.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  API_KEY_TOKEN_PREFIX,
  type ApiKeyRecord,
  isKnownSeatKeyToken,
  resolveApiKeyByToken,
  touchApiKeyUsage,
} from "./api-keys-store.js";
import {
  AUTH_RATE_LIMIT_SCOPE_API_KEY,
  AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN,
  AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET,
  type AuthRateLimiter,
  type RateLimitCheckResult,
} from "./auth-rate-limit.js";
import { resolveGatewayCredentialsFromValues } from "./credentials.js";
import { isLocalRuntimeGatewayCapabilityToken } from "./local-runtime-capability.js";
import type { OperatorScope } from "./method-scopes.js";
import {
  isLocalishHost,
  isLoopbackAddress,
  resolveRequestClientIp,
  resolveRequestClientIpOrDirectLoopback,
  isTrustedProxyAddress,
  resolveClientIp,
} from "./net.js";
import {
  ACCESS_UNAVAILABLE_CODE,
  MANAGE_IS_A_PERSONS_CODE,
  getPlatformCallerChecker,
  isDeviceShapedPlatformJwt,
  looksLikePlatformJwt,
  platformCallerManageHttpError,
  platformCallerOutcomeToHttpError,
  resolvePlatformCallerTier,
  runPlatformCallerCheck,
  type PlatformCallerHttpError,
} from "./platform-caller.js";

export type ResolvedGatewayAuthMode = "none" | "token" | "password" | "trusted-proxy";
export type ResolvedGatewayAuthModeSource = "override" | "config" | "password" | "token" | "default";

export type ResolvedGatewayAuth = {
  mode: ResolvedGatewayAuthMode;
  modeSource?: ResolvedGatewayAuthModeSource;
  token?: string;
  password?: string;
  allowTailscale: boolean;
  trustedProxy?: GatewayTrustedProxyConfig;
};

export type GatewayAuthResult = {
  ok: boolean;
  method?:
    | "none"
    | "token"
    | "password"
    | "tailscale"
    | "device-token"
    | "bootstrap-token"
    | "api-key"
    | "trusted-proxy"
    // An Arc app's own connection (`apps/app-credential.ts`), decided by the connect handler, never by the resolver.
    | "app-credential"
    // A device signed in to the Player One platform, on an instance token (`platform-token.ts`); the connect handler's too.
    | "platform-token"
    // Software presenting an exchanged platform token approved by the registered checker (`platform-caller.ts`).
    | "platform-caller";
  apiKeyId?: string;
  /** Operator-facing key name, carried so callers can attribute usage without a second lookup. */
  apiKeyName?: string;
  /** Whether the usage log may keep a prompt excerpt for this key (#430). */
  apiKeyStorePreview?: boolean;
  /**
   * The whole resolved key, scopes and contact included, so a route that
   * needs more than "the key holds this scope" reads it here rather than
   * looking the token up a second time.
   */
  apiKey?: ApiKeyRecord;
  user?: string;
  reason?: string;
  /** Present when the request was blocked by the rate limiter. */
  rateLimited?: boolean;
  /** Milliseconds the client should wait before retrying (when rate-limited). */
  retryAfterMs?: number;
  /** Structured HTTP refusal or 503 for a software caller rejected by the platform caller seam. */
  platformCallerError?: PlatformCallerHttpError;
};

type ConnectAuth = {
  token?: string;
  password?: string;
};

export type GatewayAuthSurface = "http" | "ws-control-ui";

export type AuthorizeGatewayConnectParams = {
  auth: ResolvedGatewayAuth;
  connectAuth?: ConnectAuth | null;
  req?: IncomingMessage;
  trustedProxies?: string[];
  tailscaleWhois?: TailscaleWhoisLookup;
  /**
   * Explicit auth surface. HTTP keeps Tailscale forwarded-header auth disabled.
   * WS Control UI enables it intentionally for tokenless trusted-host login.
   */
  authSurface?: GatewayAuthSurface;
  /** Optional rate limiter instance; when provided, failed attempts are tracked per IP. */
  rateLimiter?: AuthRateLimiter;
  /** Client IP used for rate-limit tracking. Falls back to proxy-aware request IP resolution. */
  clientIp?: string;
  /** Optional limiter scope; defaults to shared-secret auth scope. */
  rateLimitScope?: string;
  /** Trust X-Real-IP only when explicitly enabled. */
  allowRealIpFallback?: boolean;
};

type TailscaleUser = {
  login: string;
  name: string;
  profilePic?: string;
};

type TailscaleWhoisLookup = (ip: string) => Promise<TailscaleWhoisIdentity | null>;

function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const TAILSCALE_TRUSTED_PROXIES = ["127.0.0.1", "::1"] as const;

function resolveTailscaleClientIp(req?: IncomingMessage): string | undefined {
  if (!req) {
    return undefined;
  }
  return resolveClientIp({
    remoteAddr: req.socket?.remoteAddress ?? "",
    forwardedFor: headerValue(req.headers?.["x-forwarded-for"]),
    trustedProxies: [...TAILSCALE_TRUSTED_PROXIES],
  });
}

export function isLocalDirectRequest(
  req?: IncomingMessage,
  trustedProxies?: string[],
  allowRealIpFallback = false,
): boolean {
  if (!req) {
    return false;
  }
  const clientIp = resolveRequestClientIp(req, trustedProxies, allowRealIpFallback) ?? "";
  if (!isLoopbackAddress(clientIp)) {
    return false;
  }

  const hasForwarded = Boolean(
    req.headers?.["x-forwarded-for"] || req.headers?.["x-real-ip"] || req.headers?.["x-forwarded-host"],
  );

  const remoteIsTrustedProxy = isTrustedProxyAddress(req.socket?.remoteAddress, trustedProxies);
  return isLocalishHost(req.headers?.host) && (!hasForwarded || remoteIsTrustedProxy);
}

function getTailscaleUser(req?: IncomingMessage): TailscaleUser | null {
  if (!req) {
    return null;
  }
  const login = req.headers["tailscale-user-login"];
  if (typeof login !== "string" || !login.trim()) {
    return null;
  }
  const nameRaw = req.headers["tailscale-user-name"];
  const profilePic = req.headers["tailscale-user-profile-pic"];
  const name = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : login.trim();
  return {
    login: login.trim(),
    name,
    profilePic: typeof profilePic === "string" && profilePic.trim() ? profilePic.trim() : undefined,
  };
}

function hasTailscaleProxyHeaders(req?: IncomingMessage): boolean {
  if (!req) {
    return false;
  }
  return Boolean(req.headers["x-forwarded-for"] && req.headers["x-forwarded-proto"] && req.headers["x-forwarded-host"]);
}

function isTailscaleProxyRequest(req?: IncomingMessage): boolean {
  if (!req) {
    return false;
  }
  return isLoopbackAddress(req.socket?.remoteAddress) && hasTailscaleProxyHeaders(req);
}

async function resolveVerifiedTailscaleUser(params: {
  req?: IncomingMessage;
  tailscaleWhois: TailscaleWhoisLookup;
}): Promise<{ ok: true; user: TailscaleUser } | { ok: false; reason: string }> {
  const { req, tailscaleWhois } = params;
  const tailscaleUser = getTailscaleUser(req);
  if (!tailscaleUser) {
    return { ok: false, reason: "tailscale_user_missing" };
  }
  if (!isTailscaleProxyRequest(req)) {
    return { ok: false, reason: "tailscale_proxy_missing" };
  }
  const clientIp = resolveTailscaleClientIp(req);
  if (!clientIp) {
    return { ok: false, reason: "tailscale_whois_failed" };
  }
  const whois = await tailscaleWhois(clientIp);
  if (!whois?.login) {
    return { ok: false, reason: "tailscale_whois_failed" };
  }
  if (normalizeLogin(whois.login) !== normalizeLogin(tailscaleUser.login)) {
    return { ok: false, reason: "tailscale_user_mismatch" };
  }
  return {
    ok: true,
    user: {
      login: whois.login,
      name: whois.name ?? tailscaleUser.name,
      profilePic: tailscaleUser.profilePic,
    },
  };
}

export function resolveGatewayAuth(params: {
  authConfig?: GatewayAuthConfig | null;
  authOverride?: GatewayAuthConfig | null;
  env?: NodeJS.ProcessEnv;
  tailscaleMode?: GatewayTailscaleMode;
}): ResolvedGatewayAuth {
  const baseAuthConfig = params.authConfig ?? {};
  const authOverride = params.authOverride ?? undefined;
  const authConfig: GatewayAuthConfig = { ...baseAuthConfig };
  if (authOverride) {
    if (authOverride.mode !== undefined) {
      authConfig.mode = authOverride.mode;
    }
    if (authOverride.token !== undefined) {
      authConfig.token = authOverride.token;
    }
    if (authOverride.password !== undefined) {
      authConfig.password = authOverride.password;
    }
    if (authOverride.allowTailscale !== undefined) {
      authConfig.allowTailscale = authOverride.allowTailscale;
    }
    if (authOverride.rateLimit !== undefined) {
      authConfig.rateLimit = authOverride.rateLimit;
    }
    if (authOverride.trustedProxy !== undefined) {
      authConfig.trustedProxy = authOverride.trustedProxy;
    }
  }
  const env = params.env ?? process.env;
  const tokenRef = resolveSecretInputRef({ value: authConfig.token }).ref;
  const passwordRef = resolveSecretInputRef({ value: authConfig.password }).ref;
  const resolvedCredentials = resolveGatewayCredentialsFromValues({
    configToken: tokenRef ? undefined : authConfig.token,
    configPassword: passwordRef ? undefined : authConfig.password,
    env,
    tokenPrecedence: "config-first",
    passwordPrecedence: "config-first", // pragma: allowlist secret
  });
  const token = resolvedCredentials.token;
  const password = resolvedCredentials.password;
  const trustedProxy = authConfig.trustedProxy;

  let mode: ResolvedGatewayAuth["mode"];
  let modeSource: ResolvedGatewayAuth["modeSource"];
  if (authOverride?.mode !== undefined) {
    mode = authOverride.mode;
    modeSource = "override";
  } else if (authConfig.mode) {
    mode = authConfig.mode;
    modeSource = "config";
  } else if (password) {
    mode = "password";
    modeSource = "password";
  } else if (token) {
    mode = "token";
    modeSource = "token";
  } else {
    mode = "token";
    modeSource = "default";
  }

  const allowTailscale =
    authConfig.allowTailscale ?? (params.tailscaleMode === "serve" && mode !== "password" && mode !== "trusted-proxy");

  return {
    mode,
    modeSource,
    token,
    password,
    allowTailscale,
    trustedProxy,
  };
}

export function assertGatewayAuthConfigured(auth: ResolvedGatewayAuth, rawAuthConfig?: GatewayAuthConfig | null): void {
  if (auth.mode === "token" && !auth.token) {
    if (auth.allowTailscale) {
      return;
    }
    throw new Error(
      "gateway auth mode is token, but no token was configured (set gateway.auth.token or PLAYER_ONE_GATEWAY_TOKEN)",
    );
  }
  if (auth.mode === "password" && !auth.password) {
    if (
      rawAuthConfig?.password != null && // pragma: allowlist secret
      typeof rawAuthConfig.password !== "string" // pragma: allowlist secret
    ) {
      throw new Error(
        "gateway auth mode is password, but gateway.auth.password contains a provider reference object instead of a resolved string — bootstrap secrets (gateway.auth.password) must be plaintext strings or set via the PLAYER_ONE_GATEWAY_PASSWORD environment variable because the secrets provider system has not initialised yet at gateway startup", // pragma: allowlist secret
      );
    }
    throw new Error("gateway auth mode is password, but no password was configured");
  }
  if (auth.mode === "trusted-proxy") {
    if (!auth.trustedProxy) {
      throw new Error(
        "gateway auth mode is trusted-proxy, but no trustedProxy config was provided (set gateway.auth.trustedProxy)",
      );
    }
    if (!auth.trustedProxy.userHeader || auth.trustedProxy.userHeader.trim() === "") {
      throw new Error(
        "gateway auth mode is trusted-proxy, but trustedProxy.userHeader is empty (set gateway.auth.trustedProxy.userHeader)",
      );
    }
  }
}

/**
 * Check if the request came from a trusted proxy and extract user identity.
 * Returns the user identity if valid, or null with a reason if not.
 */
function authorizeTrustedProxy(params: {
  req?: IncomingMessage;
  trustedProxies?: string[];
  trustedProxyConfig: GatewayTrustedProxyConfig;
}): { user: string } | { reason: string } {
  const { req, trustedProxies, trustedProxyConfig } = params;

  if (!req) {
    return { reason: "trusted_proxy_no_request" };
  }

  const remoteAddr = req.socket?.remoteAddress;
  if (!remoteAddr || !isTrustedProxyAddress(remoteAddr, trustedProxies)) {
    return { reason: "trusted_proxy_untrusted_source" };
  }

  const requiredHeaders = trustedProxyConfig.requiredHeaders ?? [];
  for (const header of requiredHeaders) {
    const value = headerValue(req.headers[header.toLowerCase()]);
    if (!value || value.trim() === "") {
      return { reason: `trusted_proxy_missing_header_${header}` };
    }
  }

  const userHeaderValue = headerValue(req.headers[trustedProxyConfig.userHeader.toLowerCase()]);
  if (!userHeaderValue || userHeaderValue.trim() === "") {
    return { reason: "trusted_proxy_user_missing" };
  }

  const user = userHeaderValue.trim();

  const allowUsers = trustedProxyConfig.allowUsers ?? [];
  if (allowUsers.length > 0 && !allowUsers.includes(user)) {
    return { reason: "trusted_proxy_user_not_allowed" };
  }

  return { user };
}

function shouldAllowTailscaleHeaderAuth(authSurface: GatewayAuthSurface): boolean {
  return authSurface === "ws-control-ui";
}

export async function authorizeGatewayConnect(params: AuthorizeGatewayConnectParams): Promise<GatewayAuthResult> {
  const { auth, connectAuth, req, trustedProxies } = params;
  const tailscaleWhois = params.tailscaleWhois ?? readTailscaleWhoisIdentity;
  const authSurface = params.authSurface ?? "http";
  const allowTailscaleHeaderAuth = shouldAllowTailscaleHeaderAuth(authSurface);
  if (
    authSurface === "http" &&
    (isLocalRuntimeGatewayCapabilityToken(connectAuth?.token) ||
      isLocalRuntimeGatewayCapabilityToken(connectAuth?.password))
  ) {
    return { ok: false, reason: "unauthorized" };
  }
  const localDirect = isLocalDirectRequest(req, trustedProxies, params.allowRealIpFallback === true);

  if (auth.mode === "trusted-proxy") {
    if (!auth.trustedProxy) {
      return { ok: false, reason: "trusted_proxy_config_missing" };
    }
    if (!trustedProxies || trustedProxies.length === 0) {
      return { ok: false, reason: "trusted_proxy_no_proxies_configured" };
    }

    const result = authorizeTrustedProxy({
      req,
      trustedProxies,
      trustedProxyConfig: auth.trustedProxy,
    });

    if ("user" in result) {
      return { ok: true, method: "trusted-proxy", user: result.user };
    }
    return { ok: false, reason: result.reason };
  }

  if (auth.mode === "none") {
    return { ok: true, method: "none" };
  }

  const limiter = params.rateLimiter;
  // Unknown stays undefined, so the limiter keys it as "unknown" with no loopback exemption.
  const ip =
    params.clientIp ?? resolveRequestClientIpOrDirectLoopback(req, trustedProxies, params.allowRealIpFallback === true);
  const rateLimitScope = params.rateLimitScope ?? AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET;
  if (limiter) {
    const rlCheck: RateLimitCheckResult = limiter.check(ip, rateLimitScope);
    if (!rlCheck.allowed) {
      return {
        ok: false,
        reason: "rate_limited",
        rateLimited: true,
        retryAfterMs: rlCheck.retryAfterMs,
      };
    }
  }

  if (allowTailscaleHeaderAuth && auth.allowTailscale && !localDirect) {
    const tailscaleCheck = await resolveVerifiedTailscaleUser({
      req,
      tailscaleWhois,
    });
    if (tailscaleCheck.ok) {
      limiter?.reset(ip, rateLimitScope);
      return {
        ok: true,
        method: "tailscale",
        user: tailscaleCheck.user.login,
      };
    }
  }

  if (auth.mode === "token") {
    if (!auth.token) {
      return { ok: false, reason: "token_missing_config" };
    }
    if (!connectAuth?.token) {
      // Don't burn rate-limit slots for missing credentials — the client
      // simply hasn't provided a token yet (e.g. bare browser open).
      // Only actual *wrong* credentials should count as failures.
      return { ok: false, reason: "token_missing" };
    }
    if (!safeEqualSecret(connectAuth.token, auth.token)) {
      limiter?.recordFailure(ip, rateLimitScope);
      return { ok: false, reason: "token_mismatch" };
    }
    limiter?.reset(ip, rateLimitScope);
    return { ok: true, method: "token" };
  }

  if (auth.mode === "password") {
    const password = connectAuth?.password;
    if (!auth.password) {
      return { ok: false, reason: "password_missing_config" };
    }
    if (!password) {
      // Same as token_missing — don't penalize absent credentials.
      return { ok: false, reason: "password_missing" };
    }
    if (!safeEqualSecret(password, auth.password)) {
      limiter?.recordFailure(ip, rateLimitScope);
      return { ok: false, reason: "password_mismatch" };
    }
    limiter?.reset(ip, rateLimitScope);
    return { ok: true, method: "password" };
  }

  limiter?.recordFailure(ip, rateLimitScope);
  return { ok: false, reason: "unauthorized" };
}

/**
 * `requiredApiKeyScope` is the scope an `ek_` key must hold for this route, or
 * a list of which it must hold at least one (`/mcp` takes any MCP scope). The
 * result carries the resolved key (`apiKey`), so every key route checks scopes
 * against the same record.
 *
 * `auth` is the gateway's own credential, read only when the route also
 * accepts it (`allowGatewayAuth`); a key-only route has none to pass, and a
 * request that would need it without one is refused.
 */
function matchesGatewaySharedSecret(auth: ResolvedGatewayAuth | undefined, presented: string): boolean {
  if (!auth) {
    return false;
  }
  if (auth.mode === "token" && auth.token) {
    return safeEqualSecret(presented, auth.token);
  }
  if (auth.mode === "password" && auth.password) {
    return safeEqualSecret(presented, auth.password);
  }
  return false;
}

function normalizeHttpCallerRoute(req?: IncomingMessage): string {
  const method = (req?.method ?? "GET").toUpperCase();
  try {
    const pathname = new URL(req?.url ?? "/", "http://localhost").pathname;
    return `${method} ${pathname}`;
  } catch {
    return `${method} /`;
  }
}

export async function authorizeHttpGatewayConnect(
  params: Omit<AuthorizeGatewayConnectParams, "authSurface" | "auth"> & {
    auth?: ResolvedGatewayAuth;
    requiredApiKeyScope?: ApiKeyScope | readonly ApiKeyScope[];
    allowGatewayAuth?: boolean;
    /**
     * Which keys of the scope this route serves, when not all (the seat listener: harness session seat keys only).
     * Set in code, never from a request.
     */
    acceptApiKey?: (apiKeyId: string) => boolean;
    /**
     * Explicit operator scope from `method-scopes.ts` for software platform callers on this HTTP route.
     * Routes that omit this (or pass admin/approvals/pairing) are refused `403 manage-is-a-persons` for software
     * before the registered checker is called; never defaults to write.
     */
    platformCallerScope?: OperatorScope;
    /** Normalized HTTP route identifier passed to the platform caller checker (e.g. `"GET /v1/models"`). */
    platformCallerRoute?: string;
    /** Set false on internal probes (e.g. `/ready`) that must not invoke or emit platform caller errors. */
    allowPlatformCaller?: boolean;
  },
): Promise<GatewayAuthResult> {
  const {
    requiredApiKeyScope,
    allowGatewayAuth = true,
    auth,
    acceptApiKey,
    platformCallerScope,
    platformCallerRoute,
    allowPlatformCaller = true,
    ...gatewayParams
  } = params;
  if (requiredApiKeyScope) {
    const acceptedScopes: readonly ApiKeyScope[] =
      typeof requiredApiKeyScope === "string" ? [requiredApiKeyScope] : requiredApiKeyScope;
    const presented = gatewayParams.connectAuth?.token;
    const clientIp =
      gatewayParams.clientIp ??
      resolveRequestClientIp(
        gatewayParams.req,
        gatewayParams.trustedProxies,
        gatewayParams.allowRealIpFallback === true,
      );
    if (presented?.startsWith(API_KEY_TOKEN_PREFIX)) {
      const rateLimit = gatewayParams.rateLimiter?.check(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
      if (rateLimit && !rateLimit.allowed) {
        return {
          ok: false,
          reason: "rate_limited",
          rateLimited: true,
          retryAfterMs: rateLimit.retryAfterMs,
        };
      }
      const record = resolveApiKeyByToken(presented);
      // A key the route does not serve (`acceptApiKey`) is refused here, before the reset and
      // the usage count, so it counts as a failure like any other wrong key.
      if (record?.scopes.some((scope) => acceptedScopes.includes(scope)) && (acceptApiKey?.(record.id) ?? true)) {
        gatewayParams.rateLimiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
        try {
          touchApiKeyUsage(record.id);
        } catch {
          // Usage metering must not fail an authenticated request.
        }
        return {
          ok: true,
          method: "api-key",
          apiKeyId: record.id,
          apiKeyName: record.name,
          apiKeyStorePreview: record.storePreview,
          apiKey: record,
        };
      }
      // A seat key that has ended is refused without counting as a guess: a
      // harness that outlived its seat keeps presenting its key, and behind a
      // NAT or a proxy its failures would lock every key at that address out
      // of the endpoint. A live seat key on the wrong route still counts.
      if (record !== null || !isKnownSeatKeyToken(presented)) {
        gatewayParams.rateLimiter?.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
      }
      return { ok: false, reason: "token_mismatch" };
    }
    if (!allowGatewayAuth) {
      if (presented) {
        gatewayParams.rateLimiter?.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_API_KEY);
      }
      return { ok: false, reason: presented ? "token_mismatch" : "token_missing" };
    }
  }
  if (!auth) {
    return { ok: false, reason: "unauthorized" };
  }
  // Software presenting an exchanged platform JWT (`gateway/platform-caller.ts`): only active when the hosting
  // operator extension registered a checker, and never intercepts the gateway's own shared secret or `ek_` keys.
  const presented = gatewayParams.connectAuth?.token;
  const registeredChecker = allowPlatformCaller ? getPlatformCallerChecker() : undefined;
  if (
    registeredChecker &&
    presented &&
    !presented.startsWith(API_KEY_TOKEN_PREFIX) &&
    looksLikePlatformJwt(presented) &&
    !isDeviceShapedPlatformJwt(presented) &&
    !matchesGatewaySharedSecret(auth, presented)
  ) {
    const clientIp =
      gatewayParams.clientIp ??
      resolveRequestClientIp(
        gatewayParams.req,
        gatewayParams.trustedProxies,
        gatewayParams.allowRealIpFallback === true,
      );
    const rateLimit = gatewayParams.rateLimiter?.check(clientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN);
    if (rateLimit && !rateLimit.allowed) {
      return {
        ok: false,
        reason: "rate_limited",
        rateLimited: true,
        retryAfterMs: rateLimit.retryAfterMs,
      };
    }
    // Rule 1: refuse Manage scopes and routes with no declared tier BEFORE the checker is ever called.
    const tier = resolvePlatformCallerTier(platformCallerScope);
    if (!tier) {
      return {
        ok: false,
        reason: MANAGE_IS_A_PERSONS_CODE,
        platformCallerError: platformCallerManageHttpError(),
      };
    }
    const route = platformCallerRoute ?? normalizeHttpCallerRoute(gatewayParams.req);
    const outcome = await runPlatformCallerCheck(registeredChecker.checker, {
      token: presented,
      transport: "http",
      route,
      tier,
    });
    if (outcome.outcome === "allow") {
      gatewayParams.rateLimiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN);
      return {
        ok: true,
        method: "platform-caller",
        user: outcome.actor,
      };
    }
    if (outcome.outcome === "refuse" && outcome.code === "invalid_token") {
      gatewayParams.rateLimiter?.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN);
    }
    return {
      ok: false,
      reason: outcome.outcome === "unavailable" ? ACCESS_UNAVAILABLE_CODE : outcome.code,
      platformCallerError: platformCallerOutcomeToHttpError(outcome),
    };
  }
  return authorizeGatewayConnect({
    ...gatewayParams,
    auth,
    authSurface: "http",
  });
}

export async function authorizeWsControlUiGatewayConnect(
  params: Omit<AuthorizeGatewayConnectParams, "authSurface">,
): Promise<GatewayAuthResult> {
  return authorizeGatewayConnect({
    ...params,
    authSurface: "ws-control-ui",
  });
}
