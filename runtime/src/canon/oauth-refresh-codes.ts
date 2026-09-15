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
 * Every structured error code the runtime recognizes on an OAuth refresh
 * exchange, from any source: provider token endpoints, pi adapter metadata,
 * and the runtime's own exchange plumbing.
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
 * metadata. Narrower than the runtime recognition set on purpose: the extra
 * runtime codes are minted by the runtime's own exchange plumbing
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

/**
 * The same vocabulary in CONSUMER words.
 *
 * A notice that shows a raw code ("invalid_grant") or a raw provider error
 * teaches the operator to ignore notices. The sense is the four things an
 * operator can actually distinguish -- it expired, it was revoked, the provider
 * refused it, nobody said -- plus the one structural case where retrying was
 * never possible. Owned here because a code's meaning and a code's wording are
 * the same fact; a surface that needs different phrasing composes the sense,
 * it does not re-map the codes.
 */
export type OAuthRefreshFailureSense = "not_supported" | "expired" | "revoked" | "refused" | "unknown";

const EXPIRED_CODES: ReadonlySet<string> = new Set(["token_expired", "refresh_token_expired"]);

const REVOKED_CODES: ReadonlySet<string> = new Set([
  "access_denied",
  "refresh_token_invalidated",
  "refresh_token_revoked",
]);

/**
 * `whenUnknown` is what an ABSENT or unrecognised code means to the caller, and
 * it is not always "unknown": a state already classified terminal knows the
 * provider refused the credential even when no structured code survived the
 * exchange. Today most of them do not survive it -- the persisted
 * `OAuthRefreshFailureState["code"]` is narrowed to `refresh_not_supported`
 * (agents/auth-profiles/types.ts), so "expired" and "revoked" are reachable
 * from this vocabulary and not yet from the store.
 */
export function oauthRefreshFailureSense(
  code?: string,
  whenUnknown: OAuthRefreshFailureSense = "unknown",
): OAuthRefreshFailureSense {
  const normalized = code?.trim();
  if (!normalized || !OAUTH_REFRESH_RECOGNIZED_CODES.has(normalized)) {
    return whenUnknown;
  }
  if (normalized === "refresh_not_supported") {
    return "not_supported";
  }
  if (EXPIRED_CODES.has(normalized)) {
    return "expired";
  }
  if (REVOKED_CODES.has(normalized)) {
    return "revoked";
  }
  return "refused";
}

/**
 * A sentence FRAGMENT, so callers compose it after their own subject:
 * "xAI (FRANK) can no longer sign in: <this>."
 */
export function describeOAuthRefreshFailure(code?: string, whenUnknown: OAuthRefreshFailureSense = "unknown"): string {
  switch (oauthRefreshFailureSense(code, whenUnknown)) {
    case "not_supported":
      return "this sign-in cannot refresh itself";
    case "expired":
      return "its sign-in expired";
    case "revoked":
      return "the provider revoked it";
    case "refused":
      return "the provider refused its stored sign-in";
    default:
      return "the provider stopped accepting it and gave no reason";
  }
}
