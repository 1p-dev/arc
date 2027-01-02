import { createRemoteJWKSet } from "jose";
import * as oidc from "openid-client";
import { getVaultManagedOidcClientSecretRevision } from "../canon/platform-oidc-custody-state.js";
import type { PlatformRefreshOutcome, PlatformSessionTokens } from "../infra/platform-sessions.js";
import { logInfo, logWarn } from "../logger.js";
import { readManagedOidcClientSecret } from "../vault/platform-sign-in-custody.js";
import { getVaultUnlockEpoch } from "../vault/unlock-listeners.js";
import { verifyPlatformToken, type PlatformTokenVerdict } from "./platform-token.js";
import {
  PLAYER_ONE_OIDC_CLIENT_ID_ENV,
  PLAYER_ONE_OIDC_CLIENT_SECRET_ENV,
  PLAYER_ONE_OIDC_ISSUER_ENV,
  findRefusedPlayerOneOidcRedirectUri,
  playerOneOidcLoginUrl,
  resolvePlayerOneOidcConfig,
  resolvePlayerOneOidcConfigWithVault,
  type PlayerOneOidcConfig,
  type PlayerOnePlatformClaims,
} from "./player-one-auth-service.js";

/**
 * Sign in with Player One: the gateway as a confidential OpenID Connect client
 * of the platform auth server (the platform repo ADR-013).
 *
 * The protocol itself is `openid-client`, certified and not reimplemented
 * here: discovery, the authorize URL, the code exchange with PKCE, the
 * expected state and nonce checks, ID token validation (signature, issuer,
 * audience, expiry), the refresh grant, the end-session URL and revocation.
 * This module puts that library behind the small interface the auth service
 * and the HTTP handler call, so their tests run against a fake and the real
 * adapter is tested once against a fake issuer.
 *
 * Discovery is lazy and retried with backoff. Nothing here runs at import time
 * and nothing throws out of module scope: a wrong issuer must leave the login
 * page saying sign-in is unavailable, never crash-loop the tenant.
 */

/**
 * Why an OIDC call failed, in one word a log line can carry: one of this
 * module's own codes, or the auth server's error code when it answered one.
 */
export type PlayerOneOidcErrorCode =
  | "not_ready"
  | "invalid_response"
  | "exchange_failed"
  | "end_session_unsupported"
  | "revocation_unsupported";

export class PlayerOneOidcError extends Error {
  /** A `PlayerOneOidcErrorCode`, or the server's own `error` value. */
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PlayerOneOidcError";
    this.code = code;
  }
}

/**
 * Why sign-in is unavailable, in words the login page may show. The page
 * renders this to anyone, signed in or not, so the wire carries one of these
 * fixed sentences and never the failure itself: that names addresses and
 * library internals and goes to the gateway log only.
 */
export const PLAYER_ONE_OIDC_UNAVAILABLE_REASONS = {
  issuer_unreachable: "The Player One auth server could not be reached.",
  issuer_mismatch: "The Player One auth server does not answer for the configured issuer.",
  discovery_failed: "The Player One auth server's configuration could not be read.",
} as const;
export type PlayerOneOidcUnavailableReason = keyof typeof PLAYER_ONE_OIDC_UNAVAILABLE_REASONS;
export type PlayerOneOidcUnavailableMessage =
  (typeof PLAYER_ONE_OIDC_UNAVAILABLE_REASONS)[PlayerOneOidcUnavailableReason];

export type PlayerOneOidcStatus = { ready: true } | { ready: false; error: PlayerOneOidcUnavailableMessage };

export type PlayerOneOidcExchangeResult = {
  tokens: PlatformSessionTokens; // secret-scan-ok: type only
  claims: PlayerOnePlatformClaims;
};

export interface PlayerOneOidcClient {
  /**
   * Where the auth server may send the browser back, every one registered
   * there; the first is the default. A flow is started with one of these
   * (`selectPlayerOneOidcRedirectUri` picks it by the page's origin), and the
   * same one names the exchange and the page the browser lands on
   * (`playerOneOidcLoginUrl`), so nothing a request carries ever becomes a
   * destination. Never empty: the type says so, and `createPlayerOneOidcClient`
   * refuses an empty list at construction.
   */
  readonly redirectUris: readonly [string, ...string[]];
  randomCodeVerifier(): string;
  codeChallenge(verifier: string): Promise<string>;
  randomState(): string;
  randomNonce(): string;
  /** Runs discovery if it has not succeeded yet, and says whether sign-in is possible right now. */
  probe(): Promise<PlayerOneOidcStatus>;
  buildAuthorizationUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
    /** One of `redirectUris`: the flow's. */
    redirectUri: string;
    prompt?: "login";
    /**
     * `max_age`: 0 asks for credentials entered now, whatever session the
     * browser holds at the auth server, and obliges it to say when in the ID
     * token's `auth_time` (OpenID Connect Core 3.1.2.1). The caller checks that
     * time itself (`exchangeCode` answers it in `claims.authTime`).
     */
    maxAge?: 0;
  }): Promise<string>;
  /**
   * The code exchange, with every check the library offers: the verifier, the
   * expected state and the expected nonce, and the ID token validated. The
   * query is the callback's own; the redirect URI sent to the token endpoint
   * is the flow's configured one, never the host the callback arrived on.
   */
  exchangeCode(params: {
    callbackQuery: string;
    /** One of `redirectUris`: the one the flow was started with. */
    redirectUri: string;
    codeVerifier: string;
    expectedState: string;
    expectedNonce: string;
  }): Promise<PlayerOneOidcExchangeResult>;
  /** The refresh grant, answered as the auth service's loop reads it; never throws. */
  refresh(refreshToken: string): Promise<PlatformRefreshOutcome>;
  /** The end-session URL, sending the browser on to `/login` under `redirectUri`'s origin (one of `redirectUris`). */
  buildEndSessionUrl(params: { idToken: string; state: string; redirectUri: string }): Promise<string>;
  /** Revocation of a refresh token, best effort by the caller's choice; rejects on failure. */
  revoke(refreshToken: string): Promise<void>;
  /**
   * An instance token a device signed in to the platform presents (`platform-token.ts`), checked against the keys
   * discovery names, for this instance's own client id. Never throws: discovery or the keys not answering is
   * `unavailable`.
   */
  verifyPlatformToken(token: string): Promise<PlatformTokenVerdict>;
  /**
   * Whether the issuer's discovery lists the token-exchange grant in `grant_types_supported`, which is how a device
   * signed in to the platform gets the instance tokens `verifyPlatformToken` checks. Never throws: discovery not
   * answering is false.
   */
  offersTokenExchange(): Promise<boolean>;
}

export type PlayerOneOidcClientOptions = {
  now?: () => number;
  /** Per-request timeout, seconds; discovery and every grant share it. */
  requestTimeoutSeconds?: number;
  /** First retry delay after a failed discovery; doubles up to `maxRetryDelayMs`. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** Optional lazy secret resolver used instead of a static `config.clientSecret` when Vault holds the secret. */
  resolveClientSecret?: () => Promise<string | null>;
  /** Monotonic in-memory revision counter bumped whenever the Vault-managed secret changes. */
  getSecretRevision?: () => number;
};

const DEFAULT_REQUEST_TIMEOUT_SECONDS = 10;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
/** When the token endpoint does not say, assume the platform's documented access token lifetime. */
const DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS = 300;
const MAX_ERROR_DESCRIPTION_CHARS = 200;

/** RFC 8693's grant, as discovery lists it: the platform mints instance tokens with it. */
const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";

/** The platform's two refusals; anything else from the token endpoint is an outage. */
const REFUSAL_CODES = new Set(["invalid_grant", "access_denied"]);

/**
 * One line about an error, safe for a log and for the login page. Library
 * messages name the step that failed and the server's error code; neither
 * names a secret. Control characters are stripped because a server's
 * `error_description` is free text from another origin.
 */
export function describePlayerOneOidcError(error: unknown): string {
  let text: string;
  if (error instanceof oidc.ResponseBodyError) {
    text = `${error.error} (HTTP ${error.status})`;
  } else if (error instanceof oidc.AuthorizationResponseError) {
    text = `authorization response error ${error.error}`;
  } else if (error instanceof oidc.WWWAuthenticateChallengeError) {
    text = `unauthorized (HTTP ${error.response.status})`;
  } else if (error instanceof Error) {
    text = error.message || error.name;
    if (error.cause instanceof Error && error.cause.message) {
      text = `${text}: ${error.cause.message}`;
    } else if (error.cause instanceof Response) {
      // The library's "unexpected HTTP response status code" carries the
      // response as its cause; the status is the useful half of that.
      text = `${text} (HTTP ${error.cause.status})`;
    }
  } else {
    text = String(error);
  }
  return oneLogLine(text);
}

/** `text` as one bounded log line: control characters stripped, trimmed, cut at `MAX_ERROR_DESCRIPTION_CHARS`. */
function oneLogLine(text: string): string {
  const clean = stripControlCharacters(text).trim();
  return clean.length > MAX_ERROR_DESCRIPTION_CHARS ? `${clean.slice(0, MAX_ERROR_DESCRIPTION_CHARS)}...` : clean;
}

/** The library's code for "the document names another issuer" (`oauth4webapi`'s `JSON_ATTRIBUTE_COMPARISON`). */
const ISSUER_MISMATCH_CODE = "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED";
/** `fetch` rejects with these names when the request was cut short rather than answered. */
const REQUEST_CUT_SHORT_NAMES = new Set(["AbortError", "TimeoutError"]);

/**
 * Which fixed sentence a failed discovery maps to. Nothing listening, no such
 * host, or the request timing out is "unreachable" (a `TypeError` from
 * `fetch`, or an abort, anywhere down the cause chain); a document naming
 * another issuer is the one misconfiguration worth naming; everything else,
 * a 404 or 5xx, a body that is not the document, is "could not be read".
 */
export function unavailableReasonFor(error: unknown): PlayerOneOidcUnavailableReason {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object" && (current as { code?: unknown }).code === ISSUER_MISMATCH_CODE) {
      return "issuer_mismatch";
    }
    if (current instanceof TypeError) {
      return "issuer_unreachable";
    }
    if (typeof current === "object" && REQUEST_CUT_SHORT_NAMES.has(String((current as { name?: unknown }).name))) {
      return "issuer_unreachable";
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return "discovery_failed";
}

/** Free text from another origin, made safe for one log line: no control characters, no line breaks. */
export function stripControlCharacters(text: string): string {
  let out = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : character;
  }
  return out;
}

function claimString(claims: oidc.IDToken, name: string): string | null {
  const value = claims[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function tokensFrom(
  response: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers,
  nowMs: number,
): PlatformSessionTokens & { idToken: string } {
  const expiresIn = response.expiresIn();
  const lifetimeSeconds = typeof expiresIn === "number" ? expiresIn : DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS;
  return {
    refreshToken: response.refresh_token ?? null, // secret-scan-ok: platform credential read off the token response
    idToken: response.id_token ?? "", // secret-scan-ok: platform credential read off the token response
    accessTokenExpiresAtMs: nowMs + lifetimeSeconds * 1000,
  };
}

export function createPlayerOneOidcClient(
  config: PlayerOneOidcConfig,
  options: PlayerOneOidcClientOptions = {},
): PlayerOneOidcClient {
  const now = options.now ?? Date.now;
  const requestTimeoutSeconds = options.requestTimeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const issuerUrl = new URL(config.issuer);
  // The type says the list is never empty. This holds it past a cast or a
  // caller outside TypeScript, at construction rather than in the first
  // sign-in, where `redirectUris[0]` would otherwise reach `new URL()` as
  // undefined and the person would see a 500.
  if (config.redirectUris.length === 0) {
    throw new Error("player-one-oidc: the client needs at least one redirect URI");
  }

  let configuration: oidc.Configuration | null = null;
  let configuredRevision: number | null = null;
  let lastVaultUnlockEpoch = getVaultUnlockEpoch();
  let discoveryInFlight: Promise<oidc.Configuration> | null = null;
  let discoveryFailures = 0;
  let nextDiscoveryAtMs = 0;
  let lastDiscoveryError: string | null = null;
  /** The fixed sentence for the last failure, which is all `probe` hands to the wire. */
  let lastDiscoveryReason: PlayerOneOidcUnavailableReason = "discovery_failed";
  let outageLogged = false;
  /** The issuer's keys for instance tokens, made once from the discovered `jwks_uri`; `jose` caches and refreshes them. */
  let platformTokenKeys: ReturnType<typeof createRemoteJWKSet> | null = null;

  const currentSecretRevision = (): number | null => (options.getSecretRevision ? options.getSecretRevision() : null);

  const invalidateConfigurationOnClientAuthError = (error: unknown): void => {
    if (!options.resolveClientSecret) {
      return;
    }
    if (
      (error instanceof oidc.ResponseBodyError && (error.error === "invalid_client" || error.status === 401)) ||
      (error instanceof oidc.WWWAuthenticateChallengeError && error.response.status === 401)
    ) {
      configuration = null;
      configuredRevision = null;
      discoveryFailures = 0;
      nextDiscoveryAtMs = 0;
    }
  };

  const runDiscovery = async (): Promise<oidc.Configuration> => {
    const revisionAtStart = currentSecretRevision();
    try {
      const clientSecret = // secret-scan-ok: runtime credential resolved from vault or config
        options.resolveClientSecret ? await options.resolveClientSecret() : config.clientSecret;
      const trimmedSecret = clientSecret?.trim(); // secret-scan-ok: trims resolved runtime credential
      if (!trimmedSecret) {
        throw new Error("OIDC client secret is unavailable");
      }
      const discovered = await oidc.discovery(issuerUrl, config.clientId, trimmedSecret, undefined, {
        timeout: requestTimeoutSeconds,
        // A plain-http issuer is a development auth server on this machine;
        // the library refuses it otherwise, and so does a production issuer
        // that is not https.
        execute: issuerUrl.protocol === "http:" ? [oidc.allowInsecureRequests] : [],
      });
      configuration = discovered;
      configuredRevision = revisionAtStart;
      discoveryFailures = 0;
      lastDiscoveryError = null;
      if (outageLogged) {
        outageLogged = false;
        logInfo(`player-one-oidc: discovery succeeded for ${config.issuer}`);
      }
      return discovered;
    } catch (error) {
      discoveryFailures += 1;
      const delay = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** (discoveryFailures - 1));
      nextDiscoveryAtMs = now() + delay;
      lastDiscoveryError = describePlayerOneOidcError(error);
      lastDiscoveryReason = unavailableReasonFor(error);
      if (!outageLogged) {
        outageLogged = true;
        logWarn(
          `player-one-oidc: discovery failed for ${config.issuer}, sign-in unavailable until it succeeds: ${lastDiscoveryError}`,
        );
      }
      throw new PlayerOneOidcError("not_ready", `discovery failed: ${lastDiscoveryError}`, { cause: error });
    }
  };

  /**
   * The discovered configuration, running discovery now when it is due. Inside
   * the backoff window the last failure is answered at once, so a login page
   * polling `gateway-status` does not hammer a server that is down. Live Vault
   * secret rotation is detected via the in-memory revision counter so cached
   * status probes never touch Vault or write audit rows.
   */
  const ensureConfiguration = async (): Promise<oidc.Configuration> => {
    const currentUnlockEpoch = getVaultUnlockEpoch();
    if (currentUnlockEpoch !== lastVaultUnlockEpoch) {
      lastVaultUnlockEpoch = currentUnlockEpoch;
      discoveryFailures = 0;
      nextDiscoveryAtMs = 0;
    }
    const revision = currentSecretRevision();
    if (configuration) {
      if (revision === null || revision === configuredRevision) {
        return configuration;
      }
      configuration = null;
      configuredRevision = null;
      discoveryFailures = 0;
      nextDiscoveryAtMs = 0;
    }
    if (discoveryInFlight) {
      return await discoveryInFlight;
    }
    if (lastDiscoveryError !== null && now() < nextDiscoveryAtMs) {
      throw new PlayerOneOidcError("not_ready", `discovery failed: ${lastDiscoveryError}`);
    }
    discoveryInFlight = runDiscovery().finally(() => {
      discoveryInFlight = null;
    });
    return await discoveryInFlight;
  };

  return {
    redirectUris: config.redirectUris,
    randomCodeVerifier: () => oidc.randomPKCECodeVerifier(),
    codeChallenge: (verifier) => oidc.calculatePKCECodeChallenge(verifier),
    randomState: () => oidc.randomState(),
    randomNonce: () => oidc.randomNonce(),

    async probe() {
      try {
        await ensureConfiguration();
        return { ready: true };
      } catch {
        // The public gateway-status route forwards this to the login page, so
        // it is the fixed sentence; the failure itself was logged above.
        return { ready: false, error: PLAYER_ONE_OIDC_UNAVAILABLE_REASONS[lastDiscoveryReason] };
      }
    },

    async buildAuthorizationUrl(params) {
      const discovered = await ensureConfiguration();
      const url = oidc.buildAuthorizationUrl(discovered, {
        redirect_uri: params.redirectUri,
        scope: config.scopes,
        state: params.state,
        nonce: params.nonce,
        code_challenge: params.codeChallenge,
        code_challenge_method: "S256",
        ...(params.prompt ? { prompt: params.prompt } : {}),
        ...(params.maxAge !== undefined ? { max_age: String(params.maxAge) } : {}),
      });
      return url.toString();
    },

    async exchangeCode(params) {
      const discovered = await ensureConfiguration();
      // The flow's configured redirect URI with the callback's own query: the
      // library strips the query to form the `redirect_uri` it sends to the
      // token endpoint, and that must be the one the authorize request named
      // whatever host header the request arrived with.
      const currentUrl = new URL(params.redirectUri);
      currentUrl.search = params.callbackQuery.startsWith("?") ? params.callbackQuery : `?${params.callbackQuery}`;
      let response: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;
      try {
        response = await oidc.authorizationCodeGrant(discovered, currentUrl, {
          pkceCodeVerifier: params.codeVerifier,
          expectedState: params.expectedState,
          expectedNonce: params.expectedNonce,
          idTokenExpected: true,
        });
      } catch (error) {
        invalidateConfigurationOnClientAuthError(error);
        const code = error instanceof oidc.ResponseBodyError ? error.error : "exchange_failed";
        throw new PlayerOneOidcError(code, `code exchange failed: ${describePlayerOneOidcError(error)}`, {
          cause: error,
        });
      }
      const claims = response.claims();
      if (!claims || typeof claims.sub !== "string" || claims.sub.length === 0) {
        throw new PlayerOneOidcError("invalid_response", "code exchange answered without an ID token subject");
      }
      const tokens = tokensFrom(response, now()); // secret-scan-ok: platform credentials read off the token response
      return {
        tokens,
        claims: {
          sub: claims.sub,
          email: claimString(claims, "email"),
          name: claimString(claims, "name"),
          appRole: claimString(claims, "app_role"),
          authTime: typeof claims.auth_time === "number" && Number.isFinite(claims.auth_time) ? claims.auth_time : null,
        },
      };
    },

    async refresh(refreshToken) {
      let discovered: oidc.Configuration;
      try {
        discovered = await ensureConfiguration();
      } catch (error) {
        return { ok: false, refused: false, message: describePlayerOneOidcError(error) };
      }
      try {
        const response = await oidc.refreshTokenGrant(discovered, refreshToken);
        const tokens = tokensFrom(response, now()); // secret-scan-ok: platform credentials read off the token response
        return {
          ok: true,
          tokens: {
            refreshToken: tokens.refreshToken, // secret-scan-ok: rolled platform credential
            idToken: tokens.idToken || null, // secret-scan-ok: rolled platform credential
            accessTokenExpiresAtMs: tokens.accessTokenExpiresAtMs,
          },
        };
      } catch (error) {
        invalidateConfigurationOnClientAuthError(error);
        if (error instanceof oidc.ResponseBodyError && REFUSAL_CODES.has(error.error)) {
          return { ok: false, refused: true, code: error.error };
        }
        return { ok: false, refused: false, message: describePlayerOneOidcError(error) };
      }
    },

    async buildEndSessionUrl(params) {
      const discovered = await ensureConfiguration();
      if (!discovered.serverMetadata().end_session_endpoint) {
        throw new PlayerOneOidcError("end_session_unsupported", "the auth server publishes no end-session endpoint");
      }
      const url = oidc.buildEndSessionUrl(discovered, {
        id_token_hint: params.idToken,
        post_logout_redirect_uri: playerOneOidcLoginUrl(params.redirectUri),
        state: params.state,
      });
      return url.toString();
    },

    async revoke(refreshToken) {
      const discovered = await ensureConfiguration();
      if (!discovered.serverMetadata().revocation_endpoint) {
        throw new PlayerOneOidcError("revocation_unsupported", "the auth server publishes no revocation endpoint");
      }
      await oidc.tokenRevocation(discovered, refreshToken, { token_type_hint: "refresh_token" });
    },

    async verifyPlatformToken(token) {
      let discovered: oidc.Configuration;
      try {
        discovered = await ensureConfiguration();
      } catch (error) {
        return { ok: false, reason: "unavailable", detail: describePlayerOneOidcError(error) };
      }
      const jwksUri = discovered.serverMetadata().jwks_uri;
      if (!jwksUri) {
        return { ok: false, reason: "unavailable", detail: "the auth server publishes no jwks_uri" };
      }
      platformTokenKeys ??= createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: requestTimeoutSeconds * 1000 });
      return await verifyPlatformToken({
        token,
        issuer: config.issuer,
        audience: config.clientId,
        keys: platformTokenKeys,
        now,
      });
    },

    async offersTokenExchange() {
      try {
        const grants = (await ensureConfiguration()).serverMetadata().grant_types_supported;
        return Array.isArray(grants) && grants.includes(TOKEN_EXCHANGE_GRANT_TYPE);
      } catch {
        return false;
      }
    },
  };
}

function logPartlyConfiguredOidcWarning(env: NodeJS.ProcessEnv): void {
  if (env[PLAYER_ONE_OIDC_ISSUER_ENV]?.trim() || env[PLAYER_ONE_OIDC_CLIENT_ID_ENV]?.trim()) {
    // The refused entry is named: it is operator configuration, not a secret,
    // and without it a torn list reads as the same warning as a missing
    // secret. One bounded line of it, as with anything else logged here.
    const refused = findRefusedPlayerOneOidcRedirectUri(env);
    const refusedEntry =
      refused === null
        ? ""
        : `; the entry ${JSON.stringify(oneLogLine(refused))} in PLAYER_ONE_OIDC_REDIRECT_URI is not one (the list splits on commas, so a comma inside a redirect URI is written %2C)`;
    logWarn(
      `player-one-oidc: sign in with Player One is partly configured and stays off: it needs the issuer, the client id, the client secret and a public origin (PLAYER_ONE_GATEWAY_PUBLIC_URL or PLAYER_ONE_PUBLIC_URL, never the listen URL or a bind address such as 0.0.0.0) or an explicit redirect URI list (PLAYER_ONE_OIDC_REDIRECT_URI, separated by commas or whitespace, every entry an http(s) URL a browser can reach, with no query or fragment)${refusedEntry}`,
    );
  }
}

/**
 * The client for this process, or null when the environment does not
 * configure sign-in with Player One. A half-set configuration (an issuer or a
 * client id with no secret, no public origin to build the callback from, or a
 * redirect URI list with one unusable entry) is said once, because it is the
 * one mistake that leaves an operator with the password form and no idea why.
 */
export function createPlayerOneOidcClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options?: PlayerOneOidcClientOptions,
): PlayerOneOidcClient | null {
  const config = resolvePlayerOneOidcConfig(env);
  if (config) {
    return createPlayerOneOidcClient(config, options);
  }
  logPartlyConfiguredOidcWarning(env);
  return null;
}

/**
 * The client for this process, resolving the client secret from Vault custody
 * (or the environment when Vault sync was deferred).
 */
export async function createPlayerOneOidcClientFromVault(
  env: NodeJS.ProcessEnv = process.env,
  options?: PlayerOneOidcClientOptions & { useVault?: boolean; readClientSecret?: () => Promise<string | null> },
): Promise<PlayerOneOidcClient | null> {
  const config = await resolvePlayerOneOidcConfigWithVault(env, {
    useVault: options?.useVault,
    readClientSecret: options?.readClientSecret, // secret-scan-ok: resolver callback
  });
  if (config) {
    const readVaultSecret = // secret-scan-ok: resolver callback
      options?.readClientSecret ??
      (() => readManagedOidcClientSecret(undefined, { issuer: config.issuer, clientId: config.clientId }));
    const useVault = options?.useVault ?? env === process.env;
    if (useVault) {
      const resolveClientSecret = // secret-scan-ok: resolver callback
        options?.resolveClientSecret ??
        (async () => {
          const fromEnv = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]?.trim(); // secret-scan-ok: env fallback while vault sync is deferred
          if (fromEnv) {
            return fromEnv;
          }
          return await readVaultSecret();
        });
      return createPlayerOneOidcClient(
        { ...config, clientSecret: "" }, // secret-scan-ok: secret stays in vault or env until discovery resolves it
        {
          ...options,
          resolveClientSecret,
          getSecretRevision: options?.getSecretRevision ?? getVaultManagedOidcClientSecretRevision,
        },
      );
    }
    return createPlayerOneOidcClient(config, options);
  }
  logPartlyConfiguredOidcWarning(env);
  return null;
}
