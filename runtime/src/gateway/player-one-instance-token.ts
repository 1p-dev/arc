import { createHash } from "node:crypto";
import * as oidc from "openid-client";
import {
  getVaultManagedOidcClientSecretRevision,
  hasVaultManagedOidcClientSecretFor,
} from "../canon/platform-oidc-custody-state.js";
import { readManagedOidcClientSecretStatus } from "../vault/platform-sign-in-custody.js";
import {
  PLAYER_ONE_OIDC_CLIENT_ID_ENV,
  PLAYER_ONE_OIDC_CLIENT_SECRET_ENV,
  PLAYER_ONE_OIDC_ISSUER_ENV,
} from "./player-one-auth-service.js";
import { describePlayerOneOidcError } from "./player-one-oidc.js";

/**
 * Instance-to-platform bearer tokens obtained by OIDC client credentials using
 * this instance's own OIDC client (`PLAYER_ONE_OIDC_*`). Each platform service
 * takes its own single audience (`push` for the push relay, `models` for the
 * model proxy) so a short-lived token opens that service alone and a hosted
 * instance holds no extra long-lived secret per service (the platform repo decisions
 * D-7f83c16205ea and `plans/per-tenant-secrets.md`).
 *
 * Tokens are kept in memory until a minute before expiry (or half their life
 * for short-lived grants) and concurrent callers share one in-flight fetch.
 */

const REFRESH_MARGIN_MS = 60_000;
const DEFAULT_LIFETIME_SEC = 300;
const REQUEST_TIMEOUT_SEC = 10;

export type PlayerOneInstanceOidcClient = {
  issuer: string;
  clientId: string;
  clientSecret: string;
};

/** A token as the auth server answered it. */
export type PlayerOneInstanceTokenGrant = { accessToken: string; expiresInSec?: number };

/** Asks the auth server for one token; rejects with a message safe to log when it cannot. */
export type PlayerOneInstanceTokenFetcher = () => Promise<PlayerOneInstanceTokenGrant>;

/** The bearer for the next request, or undefined when this instance has no OIDC client to get one with. */
export type PlayerOneInstanceTokenSource = () => Promise<string | undefined>;

function parseInstanceIssuerAndClientId(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { issuer: string; clientId: string } | null {
  const issuer = env[PLAYER_ONE_OIDC_ISSUER_ENV]?.trim();
  const clientId = env[PLAYER_ONE_OIDC_CLIENT_ID_ENV]?.trim();
  if (!issuer || !clientId) {
    return null;
  }
  try {
    const url = new URL(issuer);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
  } catch {
    return null;
  }
  return { issuer, clientId };
}

/** The instance's own OIDC client from the environment, or null when it has none. */
export function resolvePlayerOneInstanceOidcClient(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): PlayerOneInstanceOidcClient | null {
  const base = parseInstanceIssuerAndClientId(env);
  const clientSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]?.trim(); // secret-scan-ok: env lookup
  if (!base || !clientSecret) {
    return null;
  }
  return { ...base, clientSecret }; // secret-scan-ok: runtime config passed on
}

function shouldLookupVaultSecretForEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  base: { issuer: string; clientId: string },
  explicitUseVault: boolean | undefined,
): boolean {
  if (explicitUseVault !== undefined) {
    return explicitUseVault;
  }
  const rawSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]; // secret-scan-ok: env lookup
  if (rawSecret !== undefined && rawSecret.trim().length === 0) {
    return false;
  }
  return env === process.env || hasVaultManagedOidcClientSecretFor(base.issuer, base.clientId);
}

export type PlayerOneInstanceOidcClientResolution =
  | { status: "available"; client: PlayerOneInstanceOidcClient }
  | { status: "not-configured" }
  | { status: "vault-unavailable"; error: unknown };

/**
 * Resolve the instance's own OIDC client from the environment or Vault custody,
 * distinguishing an unconfigured instance from a temporarily unavailable Vault.
 */
export async function resolvePlayerOneInstanceOidcClientStatusWithVault(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: { useVault?: boolean; readClientSecret?: () => Promise<string | null> } = {},
): Promise<PlayerOneInstanceOidcClientResolution> {
  const fromEnv = resolvePlayerOneInstanceOidcClient(env);
  if (fromEnv) {
    return { status: "available", client: fromEnv };
  }
  const base = parseInstanceIssuerAndClientId(env);
  if (!base) {
    return { status: "not-configured" };
  }
  if (!shouldLookupVaultSecretForEnv(env, base, options.useVault)) {
    return { status: "not-configured" };
  }
  if (options.readClientSecret) {
    try {
      const clientSecret = (await options.readClientSecret())?.trim();
      if (!clientSecret) {
        return { status: "not-configured" };
      }
      return { status: "available", client: { ...base, clientSecret } }; // secret-scan-ok: resolved runtime config passed on
    } catch (error) {
      return { status: "vault-unavailable", error };
    }
  }
  const lookup = await readManagedOidcClientSecretStatus(undefined, { issuer: base.issuer, clientId: base.clientId });
  if (lookup.status === "available") {
    return { status: "available", client: { ...base, clientSecret: lookup.secret } }; // secret-scan-ok: resolved runtime config passed on
  }
  if (lookup.status === "vault-unavailable") {
    return { status: "vault-unavailable", error: lookup.error };
  }
  return { status: "not-configured" };
}

/**
 * The instance's own OIDC client, resolving the client secret from the
 * environment or Vault custody when `PLAYER_ONE_OIDC_ISSUER` and
 * `PLAYER_ONE_OIDC_CLIENT_ID` are set.
 */
export async function resolvePlayerOneInstanceOidcClientWithVault(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: { useVault?: boolean; readClientSecret?: () => Promise<string | null> } = {},
): Promise<PlayerOneInstanceOidcClient | null> {
  const resolved = await resolvePlayerOneInstanceOidcClientStatusWithVault(env, options);
  return resolved.status === "available" ? resolved.client : null;
}

function instanceClientCacheKey(client: PlayerOneInstanceOidcClient, audience: string | null): string {
  const secretDigest = createHash("sha256").update(client.clientSecret, "utf8").digest("hex");
  return `${client.issuer}\0${client.clientId}\0${audience ?? ""}\0${secretDigest}`;
}

/**
 * The client-credentials grant through `openid-client`: discovery once, then
 * `grant_type=client_credentials` with the optional requested `audience`.
 */
export function createOidcInstanceTokenFetcher(
  client: PlayerOneInstanceOidcClient,
  options: { audience?: string | null; label?: string; fetchImpl?: typeof fetch },
): PlayerOneInstanceTokenFetcher {
  const issuerUrl = new URL(client.issuer);
  const audience =
    typeof options.audience === "string" && options.audience.trim().length > 0 ? options.audience.trim() : null;
  const label = options.label?.trim() || audience || "platform";
  // The library's fetch takes a narrower body than the DOM's `fetch`; the global one is what it calls by default.
  const customFetch = options.fetchImpl as unknown as oidc.CustomFetch | undefined;
  let configuration: Promise<oidc.Configuration> | null = null;
  const discover = async (): Promise<oidc.Configuration> => {
    const discovered = await oidc.discovery(issuerUrl, client.clientId, client.clientSecret, undefined, {
      timeout: REQUEST_TIMEOUT_SEC,
      // A plain-http issuer is a development or local-test auth server.
      execute: issuerUrl.protocol === "http:" ? [oidc.allowInsecureRequests] : [],
      ...(customFetch ? { [oidc.customFetch]: customFetch } : {}),
    });
    if (customFetch) {
      discovered[oidc.customFetch] = customFetch;
    }
    return discovered;
  };
  return async () => {
    try {
      configuration ??= discover().catch((error: unknown) => {
        // A failed discovery is tried again on the next request, not remembered.
        configuration = null;
        throw error;
      });
      const response = await oidc.clientCredentialsGrant(await configuration, audience ? { audience } : {});
      const expiresIn = response.expiresIn();
      return { accessToken: response.access_token, expiresInSec: expiresIn }; // secret-scan-ok: platform credential read off the token response
    } catch (error) {
      throw new Error(`${label} token not issued: ${describePlayerOneOidcError(error)}`, {
        cause: error,
      });
    }
  };
}

export type PlayerOneInstanceCachedToken = {
  accessToken: string;
  expiresAtMs: number;
};

export type PlayerOneInstanceTokenGrantCache = ((options?: {
  forceRefresh?: boolean;
}) => Promise<PlayerOneInstanceCachedToken | undefined>) & {
  /** Return the currently held non-expiring token synchronously without I/O. */
  peekValid: () => PlayerOneInstanceCachedToken | undefined;
};

/**
 * Keeps one token until shortly before it ends, shares concurrent fetches, and
 * allows callers to force a fresh grant (for example after a 401).
 */
export function createInstanceTokenGrantCache(params: {
  requestGrant: PlayerOneInstanceTokenFetcher | null;
  now?: () => number;
}): PlayerOneInstanceTokenGrantCache {
  const now = params.now ?? Date.now;
  let held: { accessToken: string; expiresAtMs: number; refreshAtMs: number } | null = null;
  let inFlight: Promise<PlayerOneInstanceCachedToken> | null = null;
  const getGrant = async (options?: { forceRefresh?: boolean }) => {
    const requestGrant = params.requestGrant;
    if (!requestGrant) {
      return undefined;
    }
    if (options?.forceRefresh) {
      held = null;
    }
    if (held && now() < held.refreshAtMs) {
      return { accessToken: held.accessToken, expiresAtMs: held.expiresAtMs };
    }
    inFlight ??= (async () => {
      try {
        const grant = await requestGrant();
        const lifetimeMs = (grant.expiresInSec ?? DEFAULT_LIFETIME_SEC) * 1000;
        const issuedAtMs = now();
        const expiresAtMs = issuedAtMs + lifetimeMs;
        held = {
          accessToken: grant.accessToken, // secret-scan-ok: platform credential kept in memory only
          expiresAtMs,
          refreshAtMs: issuedAtMs + Math.max(0, lifetimeMs - Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2)),
        };
        return { accessToken: held.accessToken, expiresAtMs };
      } finally {
        inFlight = null;
      }
    })();
    return await inFlight;
  };
  getGrant.peekValid = (): PlayerOneInstanceCachedToken | undefined =>
    held && now() < held.refreshAtMs ? { accessToken: held.accessToken, expiresAtMs: held.expiresAtMs } : undefined;
  return getGrant;
}

/** Keeps one token until shortly before it ends, and shares a fetch between callers that ask at once. */
export function createInstanceTokenSource(params: {
  requestGrant: PlayerOneInstanceTokenFetcher | null;
  now?: () => number;
}): PlayerOneInstanceTokenSource {
  const getGrant = createInstanceTokenGrantCache(params);
  return async () => (await getGrant())?.accessToken;
}

/** True when a token-minting error represents a 400/401 client credential refusal from the auth server. */
export function isOidcClientCredentialsRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof oidc.ResponseBodyError && (current.status === 400 || current.status === 401)) {
      return true;
    }
    if (
      current instanceof oidc.WWWAuthenticateChallengeError &&
      (current.response.status === 400 || current.response.status === 401)
    ) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/**
 * The source for this process's environment and Vault custody: the OIDC
 * client's token for `audience`, or none. Re-keys automatically if the
 * Vault-managed client secret rotates at runtime.
 */
export function createInstanceTokenSourceFromEnv(
  audience: string | null | undefined,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: {
    label?: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    useVault?: boolean;
    readClientSecret?: () => Promise<string | null>;
  } = {},
): PlayerOneInstanceTokenSource {
  const normalizedAudience = typeof audience === "string" && audience.trim().length > 0 ? audience.trim() : null;
  let cached: {
    key: string;
    issuer: string;
    clientId: string;
    envSecret: string | null;
    revision: number;
    cache: PlayerOneInstanceTokenGrantCache;
  } | null = null;
  return async () => {
    const base = parseInstanceIssuerAndClientId(env);
    if (!base) {
      cached = null;
      return undefined;
    }
    const envSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]?.trim() || null; // secret-scan-ok: env lookup
    const revision = getVaultManagedOidcClientSecretRevision();
    if (
      !options.readClientSecret &&
      cached &&
      cached.issuer === base.issuer &&
      cached.clientId === base.clientId &&
      cached.envSecret === envSecret &&
      cached.revision === revision
    ) {
      const valid = cached.cache.peekValid();
      if (valid) {
        return valid.accessToken;
      }
    }
    const client = await resolvePlayerOneInstanceOidcClientWithVault(env, {
      useVault: options.useVault,
      readClientSecret: options.readClientSecret,
    });
    if (!client) {
      cached = null;
      return undefined;
    }
    const key = instanceClientCacheKey(client, normalizedAudience);
    if (!cached || cached.key !== key) {
      cached = {
        key,
        issuer: client.issuer,
        clientId: client.clientId,
        envSecret,
        revision,
        cache: createInstanceTokenGrantCache({
          requestGrant: createOidcInstanceTokenFetcher(client, {
            audience: normalizedAudience,
            label: options.label,
            fetchImpl: options.fetchImpl,
          }),
          now: options.now,
        }),
      };
    } else {
      cached.envSecret = envSecret;
      cached.revision = revision;
    }
    return (await cached.cache())?.accessToken;
  };
}
