/**
 * The closed vocabulary of how an interactive sign-in ends.
 *
 * One home, dependency-free, because two modules read it: the connect path
 * that decides the outcome (oauth-connect-common.ts) and the durable trail's
 * allowlist (oauth-debug-log.ts), which drops any value it does not know. A
 * second copy in either would let a new outcome be returned but silently
 * vanish from the trail -- the record an investigation reads.
 */

/** Where a completed sign-in landed, relative to the row it was started from. */
export const OAUTH_CONNECT_OUTCOMES = [
  /** No reconnect intent: a first or additional sign-in. */
  "connected",
  /** The sign-in rebound the row the operator started it from. */
  "reconnected",
  /** A new row took over from the origin, whose identity did not provably match (#485). */
  "replaced",
  /** The sign-in belongs to another account that is already connected; the origin was not reconnected. */
  "other_account",
] as const;

export type OAuthConnectOutcome = (typeof OAUTH_CONNECT_OUTCOMES)[number];

/** Why a sign-in did not complete. */
export const OAUTH_CONNECT_FAILURE_CODES = [
  /** No pending sign-in under that id: it timed out, was already used, or the
   * gateway restarted between starting the sign-in and pasting the code. */
  "session_expired",
  /** No session id, callback URL or authorization code reached the handler. */
  "missing_input",
  /** The provider's page returned an error instead of a code. */
  "provider_error",
  /** The pasted redirect carried a state that does not belong to this sign-in. */
  "state_mismatch",
  /** The token endpoint could not be reached. */
  "exchange_unreachable",
  /** The token endpoint refused the code. */
  "exchange_rejected",
  /** The token response lacked a token or an expiry. */
  "incomplete_tokens",
  /** The credential could not be stored. */
  "write_failed",
  /** The sign-in belongs to another account that is already connected. */
  "other_account",
  /** The handler threw. */
  "internal_error",
] as const;

export type OAuthConnectFailureCode = (typeof OAUTH_CONNECT_FAILURE_CODES)[number];
