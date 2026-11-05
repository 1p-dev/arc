// A fresh platform sign-in as the backup re-check (#88).
//
// On an installation that signs people in through the platform, nobody has a
// password here, so the password re-check (`backup/reauth.ts`) has nothing to
// ask for. It asks for a fresh sign-in instead. The page opens the gateway's
// sign-in start with `purpose=reauth` in a window of its own, holding a PKCE
// verifier whose challenge goes out on the start, and the gateway asks the auth
// server for credentials entered now (`prompt=login`, `max_age=0`). At the
// callback, `recordPlatformReauth` keeps who signed in under a one-time code and
// sends the window to `/login?reauth=`, which hands the code to the page that
// asked and closes. The page sends the code and its verifier with the one
// backup request that needs them, and `spendPlatformReauth` spends the record
// there: the same person as the connection's signed-in user, still an
// administrator by the fresh token, the verifier matching, inside two minutes.
//
// Nothing else is kept. The platform tokens the exchange returned are revoked at
// once, the roster is not written (a different account signing in in that
// window is refused when the code is spent, not added), and nobody is signed in.
//
// The ID token's `auth_time` is what makes it fresh. `prompt=login` is a request
// a browser holding a session at the auth server can route around, so a token
// that does not say when the person last entered their credentials, or says it
// was before this flow began, proves nothing and is refused.

import { deriveCodeChallenge } from "../infra/device-code.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logInfo, logWarn } from "../logger.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  platformRole,
  playerOneOidcLoginUrl,
  type PlayerOneAuthService,
  type PlayerOneOidcFlow,
} from "./player-one-auth-service.js";
// Types only: the backup re-check imports this file, and must not load the OIDC library with it.
import type { PlayerOneOidcClient, PlayerOneOidcExchangeResult } from "./player-one-oidc.js";

/** The start route's `purpose` value that asks for a re-check rather than a sign-in. */
export const PLATFORM_REAUTH_PURPOSE = "reauth";

/**
 * How far the auth server's clock may sit behind this one: a sign-in this long
 * before the flow began still counts as fresh. Kept short, because a browser
 * that signed in at the auth server just before the flow can skip the form
 * (`prompt=login` is routable around), and this is the window it would have.
 * `auth_time` is whole seconds, and a person takes longer than that to sign in.
 */
export const PLATFORM_REAUTH_EARLY_SKEW_MS = 10 * 1000;

/** How far the auth server's clock may sit ahead of this one: a sign-in this far in the future is not refused for it. */
export const PLATFORM_REAUTH_LATE_SKEW_MS = 60 * 1000;

/** The latest `auth_time` read as a time at all, in seconds (the year 5138); anything past it is a broken token, not a clock. */
const MAX_AUTH_TIME_SECONDS = 1e11;

/**
 * What the re-check window can be told on `/login?reauth_error=`, and nothing
 * else. `reauth_unsupported` means the auth server does not say when the person
 * signed in, so no fresh sign-in can be proved on this installation yet.
 */
export const PLATFORM_REAUTH_ERRORS = [
  "reauth_unsupported",
  "access_denied",
  "login_required",
  "exchange_failed",
  "sign_in_failed",
] as const;

export type PlatformReauthError = (typeof PLATFORM_REAUTH_ERRORS)[number];

/** The query names the `/login` page reads for a re-check, kept apart from a sign-in's `code` and `error`. */
export const PLATFORM_REAUTH_QUERY = { code: "reauth", error: "reauth_error", challenge: "for" } as const;

/**
 * `/login` under the flow's configured origin, carrying the re-check's result
 * and the challenge it answers, so the page that started this attempt knows
 * the answer is its own.
 */
export function platformReauthPageUrl(
  redirectUri: string,
  challenge: string,
  outcome: { code: string } | { error: PlatformReauthError },
): string {
  const target = new URL(playerOneOidcLoginUrl(redirectUri));
  if ("code" in outcome) {
    target.searchParams.set(PLATFORM_REAUTH_QUERY.code, outcome.code);
  } else {
    target.searchParams.set(PLATFORM_REAUTH_QUERY.error, outcome.error);
  }
  target.searchParams.set(PLATFORM_REAUTH_QUERY.challenge, challenge);
  return target.toString();
}

/**
 * The callback's half for a re-check flow: revoke what the exchange handed
 * over, check the sign-in is fresh, and keep who signed in under `code`.
 * Answers where to send the window.
 */
export function recordPlatformReauth(params: {
  flow: PlayerOneOidcFlow;
  exchanged: PlayerOneOidcExchangeResult;
  code: string;
  service: Pick<PlayerOneAuthService, "storeOidcReauth">;
  oidc: Pick<PlayerOneOidcClient, "revoke">;
  nowMs: number;
}): string {
  const { flow, exchanged, nowMs } = params;
  const refreshToken = exchanged.tokens.refreshToken; // secret-scan-ok: platform credential, revoked below and never kept
  if (refreshToken) {
    void params.oidc.revoke(refreshToken).catch((error: unknown) => {
      logWarn(`player-one-auth: re-check sign-in tokens could not be revoked: ${formatErrorMessage(error)}`);
    });
  }
  const authTime = exchanged.claims.authTime;
  if (typeof authTime !== "number") {
    logWarn(
      "player-one-auth: re-check refused: the auth server's ID token carries no auth_time, so a fresh sign-in cannot be proved",
    );
    return platformReauthPageUrl(flow.redirectUri, flow.challenge, { error: "reauth_unsupported" });
  }
  if (!Number.isInteger(authTime) || authTime <= 0 || authTime > MAX_AUTH_TIME_SECONDS) {
    logWarn(`player-one-auth: re-check refused: the ID token's auth_time ${authTime} is not a time`);
    return platformReauthPageUrl(flow.redirectUri, flow.challenge, { error: "sign_in_failed" });
  }
  const authTimeMs = authTime * 1000;
  if (
    authTimeMs < flow.createdAtMs - PLATFORM_REAUTH_EARLY_SKEW_MS ||
    authTimeMs > nowMs + PLATFORM_REAUTH_LATE_SKEW_MS
  ) {
    logWarn(
      `player-one-auth: re-check refused: auth_time ${new Date(authTimeMs).toISOString()} is not inside the flow, which began ${new Date(flow.createdAtMs).toISOString()}`,
    );
    return platformReauthPageUrl(flow.redirectUri, flow.challenge, { error: "sign_in_failed" });
  }
  params.service.storeOidcReauth(params.code, {
    // Trimmed, as the roster keys a platform user (`upsertPlatformUser`).
    sub: exchanged.claims.sub.trim(),
    role: platformRole(exchanged.claims.appRole),
    challenge: flow.challenge,
    createdAtMs: nowMs,
  });
  logInfo(`player-one-auth: re-check sign-in recorded for subject ${exchanged.claims.sub}`);
  return platformReauthPageUrl(flow.redirectUri, flow.challenge, { code: params.code });
}

/** What a backup request carries for a platform re-check. */
export interface PlatformReauthProof {
  code: string;
  codeVerifier: string;
}

/**
 * Spend a re-check's code for `userId`, the user signed in on the requesting
 * connection. The record is taken first, so whatever the outcome the code buys
 * one attempt. True only when the verifier matches the page that started it,
 * the same person signed in, and the fresh token still makes them an
 * administrator.
 */
export function spendPlatformReauth(params: {
  service: Pick<PlayerOneAuthService, "takeOidcReauth">;
  proof: PlatformReauthProof;
  userId: string;
}): boolean {
  const record = params.service.takeOidcReauth(params.proof.code);
  if (!record) {
    logWarn("player-one-auth: re-check refused: unknown or expired code");
    return false;
  }
  if (!safeEqualSecret(deriveCodeChallenge(params.proof.codeVerifier), record.challenge)) {
    logWarn("player-one-auth: re-check refused: the verifier does not match the page that started it");
    return false;
  }
  if (record.sub !== params.userId) {
    logWarn(`player-one-auth: re-check refused: subject ${record.sub} signed in, user ${params.userId} asked`);
    return false;
  }
  if (record.role !== "admin") {
    logWarn(`player-one-auth: re-check refused: the fresh sign-in gives ${record.sub} the role ${record.role}`);
    return false;
  }
  return true;
}
