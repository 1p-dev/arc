import * as oidc from "openid-client";
import {
  PLAYER_ONE_OIDC_CLIENT_ID_ENV,
  PLAYER_ONE_OIDC_CLIENT_SECRET_ENV,
  PLAYER_ONE_OIDC_ISSUER_ENV,
} from "../gateway/player-one-auth-service.js";
import { describePlayerOneOidcError } from "../gateway/player-one-oidc.js";

/**
 * The bearer the push relay knows this instance by: a token for the audience
 * `push` alone, which the gateway gets itself from the platform's auth server
 * by client credentials, as its own OIDC client (`PLAYER_ONE_OIDC_*`, the
 * client sign in with Player One already uses). The token opens the relay and
 * nothing else, the platform's API included, and lives minutes, so a hosted
 * instance holds no second long-lived secret for push (1p-platform decision
 * D-7f83c16205ea).
 *
 * It is kept until a minute before it ends (half its life, for a short one)
 * and fetched again on the next send after that; two sends at once share one
 * fetch. An instance with no OIDC client (a self-hosted install that has not
 * registered with the platform) has no token, and its relayed sends go without
 * one, which the platform's relay refuses.
 */

/** The audience the relay takes, and the only one asked for. */
export const PUSH_RELAY_AUDIENCE = "push";

const REFRESH_MARGIN_MS = 60_000;
const DEFAULT_LIFETIME_SEC = 300;
const REQUEST_TIMEOUT_SEC = 10;

export type PushRelayClient = { issuer: string; clientId: string; clientSecret: string };

/** A token as the auth server answered it. */
export type PushRelayTokenGrant = { accessToken: string; expiresInSec?: number };

/** Asks the auth server for one token; rejects with a message safe to log when it cannot. */
export type PushRelayTokenFetcher = () => Promise<PushRelayTokenGrant>;

/** The bearer for the next send, or undefined when this instance has no client to get one with. Rejects when it has one and the auth server refused or could not be reached. */
export type PushRelayTokenSource = () => Promise<string | undefined>;

/** The instance's own OIDC client from the environment, or null when it has none. */
export function resolvePushRelayClient(env: NodeJS.ProcessEnv = process.env): PushRelayClient | null {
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
 * The client-credentials grant through `openid-client`, as sign in with
 * Player One does its grants (`gateway/player-one-oidc.ts`): discovery once,
 * then `grant_type=client_credentials` with `audience=push`.
 */
export function createOidcPushRelayTokenFetcher(
  client: PushRelayClient,
  options: { fetchImpl?: typeof fetch } = {},
): PushRelayTokenFetcher {
  const issuerUrl = new URL(client.issuer);
  // The library's fetch takes a narrower body than the DOM's `fetch`; the global one is what it calls by default.
  const customFetch = options.fetchImpl as unknown as oidc.CustomFetch | undefined;
  let configuration: Promise<oidc.Configuration> | null = null;
  const discover = async (): Promise<oidc.Configuration> => {
    const discovered = await oidc.discovery(issuerUrl, client.clientId, client.clientSecret, undefined, {
      timeout: REQUEST_TIMEOUT_SEC,
      // A plain-http issuer is a development auth server on this machine.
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
        // A failed discovery is tried again on the next send, not remembered.
        configuration = null;
        throw error;
      });
      const response = await oidc.clientCredentialsGrant(await configuration, { audience: PUSH_RELAY_AUDIENCE });
      const expiresIn = response.expiresIn();
      return { accessToken: response.access_token, expiresInSec: expiresIn }; // secret-scan-ok: platform credential read off the token response
    } catch (error) {
      throw new Error(`push relay token not issued: ${describePlayerOneOidcError(error)}`, { cause: error });
    }
  };
}

/** Keeps one token until shortly before it ends, and shares a fetch between sends that ask at once. */
export function createPushRelayTokenSource(params: {
  requestGrant: PushRelayTokenFetcher | null;
  now?: () => number;
}): PushRelayTokenSource {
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

/** The source for this process's environment: the OIDC client's token, or none. */
export function createPushRelayTokenSourceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): PushRelayTokenSource {
  const client = resolvePushRelayClient(env);
  return createPushRelayTokenSource({
    requestGrant: client ? createOidcPushRelayTokenFetcher(client, { fetchImpl: options.fetchImpl }) : null,
    now: options.now,
  });
}
