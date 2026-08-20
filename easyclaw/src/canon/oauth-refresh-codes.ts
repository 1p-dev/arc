/**
 * Canon fact 1: the OAuth refresh error-code vocabulary.
 *
 * This module is the single owner of every set of structured OAuth refresh
 * error codes. Consumers import from here; copies that physically cannot
 * import (the pi dist patch in scripts/patch-pi-ai-oauth-urls.mjs) are pinned
 * to these sets by parity tests in oauth-refresh-codes.test.ts. Do not add a
 * code anywhere else -- the #480 incident was a dead token classified
 * transient for eleven days because one of five copies of this vocabulary was
 * missing the provider's real verdict code.
 *
 * Background: planning/single-source-of-truth/PLAN.md (fact 1) and
 * planning/single-source-of-truth/sections/classification-cooldowns-refresh.md
 * section 1.4 (the copy census this module collapses).
 */

/**
 * Every structured error code the gateway recognizes on an OAuth refresh
 * exchange, from any source: provider token endpoints, pi adapter metadata,
 * and the gateway's own exchange plumbing.
 */
export const OAUTH_REFRESH_RECOGNIZED_CODES: ReadonlySet<string> = new Set([
  "access_denied",
  "api_error",
  "authentication_error",
  "exchange_failed",
  "insufficient_scope",
  "invalid_client",
  "invalid_expires_in",
  "invalid_grant",
  "invalid_refresh_token",
  "invalid_request",
  "invalid_request_error",
  "invalid_response_json",
  "invalid_scope",
  "invalid_token",
  "missing_access_token",
  "missing_refresh_token",
  "network_error",
  "overloaded_error",
  "permission_error",
  "provider_rejected",
  "rate_limit_error",
  "refresh_not_supported",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "request_timeout",
  "server_error",
  "temporarily_unavailable",
  "token_expired",
  "unauthorized_client",
  "unsupported_grant_type",
]);

/**
 * The codes that mean THIS REFRESH CREDENTIAL IS DEAD: retrying cannot
 * succeed, the operator has to sign in again.
 *
 * invalid_token and authentication_error stay transient DELIBERATELY: on a
 * refresh exchange they are ambiguous between access-token and client-auth
 * problems, and a false terminal signs a live account out.
 */
export const OAUTH_REFRESH_TERMINAL_CODES: ReadonlySet<string> = new Set([
  "invalid_grant",
  // OpenAI Codex answers a dead refresh token with 401 invalid_refresh_token
  // (#480, observed verbatim on a live tenant). Absent from this set it
  // classified transient and retried hourly for eleven days.
  "invalid_refresh_token",
  // OpenAI also answers an expired (rather than revoked) refresh token with
  // 401 token_expired -- captured live from auth.openai.com on 2026-08-20.
  // Same operator meaning: sign in again.
  "token_expired",
  "missing_refresh_token",
  "refresh_not_supported",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
]);

/**
 * The subset of codes pi's patched OAuth adapters can attach as validated
 * metadata. Narrower than the gateway recognition set on purpose: the extra
 * gateway codes are minted by the gateway's own exchange plumbing
 * (exchange_failed, network_error, ...) and never appear in provider token
 * responses that pi adapters read.
 *
 * The pi dist patch embeds a copy of this exact set; the parity test pins it.
 */
export const PI_OAUTH_REFRESH_RECOGNIZED_CODES: ReadonlySet<string> = new Set([
  "access_denied",
  "authentication_error",
  "invalid_client",
  "invalid_grant",
  "invalid_refresh_token",
  "invalid_request",
  "invalid_request_error",
  "invalid_scope",
  "permission_error",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "server_error",
  "temporarily_unavailable",
  "token_expired",
  "unauthorized_client",
  "unsupported_grant_type",
]);

function intersection(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...a].filter((value) => b.has(value)));
}

/**
 * Terminal codes as seen through pi adapter metadata: DERIVED, never listed.
 * A code is pi-terminal exactly when it is terminal AND a code pi can emit,
 * so this set cannot drift from either parent. The per-adapter terminal sets
 * embedded in the pi dist patch are pinned to this set by the parity test.
 */
export const PI_OAUTH_REFRESH_TERMINAL_CODES: ReadonlySet<string> = intersection(
  OAUTH_REFRESH_TERMINAL_CODES,
  PI_OAUTH_REFRESH_RECOGNIZED_CODES,
);
