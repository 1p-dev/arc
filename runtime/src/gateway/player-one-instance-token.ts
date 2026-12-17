import * as oidc from "openid-client";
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

/** The instance's own OIDC client from the environment, or null when it has none. */
export function resolvePlayerOneInstanceOidcClient(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): PlayerOneInstanceOidcClient | null {
  const issuer = env[PLAYER_ONE_OIDC_ISSUER_ENV]?.trim();
  const clientId = env[PLAYER_ONE_OIDC_CLIENT_ID_ENV]?.trim();
  const clientSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]?.trim(); // secret-scan-ok: env lookup
  if (!issuer || !clientId || !clientSecret) {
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
  return { issuer, clientId, clientSecret }; // secret-scan-ok: runtime config passed on
}

/**
 * The client-credentials grant through `openid-client`: discovery once, then
 * `grant_type=client_credentials` with the single requested `audience`.
 */
export function createOidcInstanceTokenFetcher(
  client: PlayerOneInstanceOidcClient,
  options: { audience: string; label?: string; fetchImpl?: typeof fetch },
): PlayerOneInstanceTokenFetcher {
  const issuerUrl = new URL(client.issuer);
  const label = options.label?.trim() || options.audience;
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
      const response = await oidc.clientCredentialsGrant(await configuration, {
        audience: options.audience,
      });
      const expiresIn = response.expiresIn();
      return { accessToken: response.access_token, expiresInSec: expiresIn }; // secret-scan-ok: platform credential read off the token response
    } catch (error) {
      throw new Error(`${label} token not issued: ${describePlayerOneOidcError(error)}`, {
        cause: error,
      });
    }
  };
}

/** Keeps one token until shortly before it ends, and shares a fetch between callers that ask at once. */
export function createInstanceTokenSource(params: {
  requestGrant: PlayerOneInstanceTokenFetcher | null;
  now?: () => number;
}): PlayerOneInstanceTokenSource {
  const now = params.now ?? Date.now;
  let held: { accessToken: string; refreshAtMs: number } | null = null;
  let inFlight: Promise<string> | null = null;
  return async () => {
    const requestGrant = params.requestGrant;
    if (!requestGrant) {
      return undefined;
    }
    if (held && now() < held.refreshAtMs) {
      return held.accessToken;
    }
    inFlight ??= (async () => {
      try {
        const grant = await requestGrant();
        const lifetimeMs = (grant.expiresInSec ?? DEFAULT_LIFETIME_SEC) * 1000;
        held = {
          accessToken: grant.accessToken, // secret-scan-ok: platform credential kept in memory only
          refreshAtMs: now() + Math.max(0, lifetimeMs - Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2)),
        };
        return grant.accessToken;
      } finally {
        inFlight = null;
      }
    })();
    return await inFlight;
  };
}

/** The source for this process's environment: the OIDC client's token for `audience`, or none. */
export function createInstanceTokenSourceFromEnv(
  audience: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: { label?: string; fetchImpl?: typeof fetch; now?: () => number } = {},
): PlayerOneInstanceTokenSource {
  const client = resolvePlayerOneInstanceOidcClient(env);
  return createInstanceTokenSource({
    requestGrant: client
      ? createOidcInstanceTokenFetcher(client, {
          audience,
          label: options.label,
          fetchImpl: options.fetchImpl,
        })
      : null,
    now: options.now,
  });
}
