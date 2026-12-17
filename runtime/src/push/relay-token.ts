import {
  createInstanceTokenSource,
  createInstanceTokenSourceFromEnv,
  createOidcInstanceTokenFetcher,
  resolvePlayerOneInstanceOidcClient,
  type PlayerOneInstanceOidcClient,
  type PlayerOneInstanceTokenFetcher,
  type PlayerOneInstanceTokenGrant,
  type PlayerOneInstanceTokenSource,
} from "../gateway/player-one-instance-token.js";

/**
 * The bearer the push relay knows this instance by: a token for the audience
 * `push` alone, which the gateway gets itself from the platform's auth server
 * by client credentials, as its own OIDC client (`PLAYER_ONE_OIDC_*`, the
 * client sign in with Player One already uses). The token opens the relay and
 * nothing else, the platform's API included, and lives minutes, so a hosted
 * instance holds no second long-lived secret for push (the platform repo decision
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
const PUSH_RELAY_TOKEN_LABEL = "push relay";

export type PushRelayClient = PlayerOneInstanceOidcClient;

/** A token as the auth server answered it. */
export type PushRelayTokenGrant = PlayerOneInstanceTokenGrant;

/** Asks the auth server for one token; rejects with a message safe to log when it cannot. */
export type PushRelayTokenFetcher = PlayerOneInstanceTokenFetcher;

/** The bearer for the next send, or undefined when this instance has no client to get one with. Rejects when it has one and the auth server refused or could not be reached. */
export type PushRelayTokenSource = PlayerOneInstanceTokenSource;

/** The instance's own OIDC client from the environment, or null when it has none. */
export function resolvePushRelayClient(env: NodeJS.ProcessEnv = process.env): PushRelayClient | null {
  return resolvePlayerOneInstanceOidcClient(env);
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
  return createOidcInstanceTokenFetcher(client, {
    audience: PUSH_RELAY_AUDIENCE,
    label: PUSH_RELAY_TOKEN_LABEL,
    fetchImpl: options.fetchImpl,
  });
}

/** Keeps one token until shortly before it ends, and shares a fetch between sends that ask at once. */
export function createPushRelayTokenSource(params: {
  requestGrant: PushRelayTokenFetcher | null;
  now?: () => number;
}): PushRelayTokenSource {
  return createInstanceTokenSource(params);
}

/** The source for this process's environment: the OIDC client's token, or none. */
export function createPushRelayTokenSourceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): PushRelayTokenSource {
  return createInstanceTokenSourceFromEnv(PUSH_RELAY_AUDIENCE, env, {
    label: PUSH_RELAY_TOKEN_LABEL,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
}
