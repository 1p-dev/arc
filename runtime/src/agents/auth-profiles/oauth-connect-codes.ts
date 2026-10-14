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
  /** The sign-in could not begin: an unsupported provider, or the provider's
   * sign-in endpoints could not be read. */
  "start_failed",
  /** No pending sign-in under that id because it timed out, or because the id
   * is not one this gateway issued. */
  "session_expired",
  /** No pending sign-in under that id because the gateway restarted (or the
   * instance rolled) between starting the sign-in and pasting the code: the
   * pending session lives in process memory. */
  "session_restarted",
  /** No pending sign-in under that id because it already ended: a code was
   * redeemed with it, or an exchange failure closed it. */
  "session_used",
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

/**
 * What each failure means, in a few words the Providers card can show after
 * the sign-in window is gone ("Last sign-in failed at 11:05: <summary>.").
 * The sign-in itself answers with fuller, provider-specific words; this is the
 * reading of a bare code from the trail. A `Record` so a new code cannot be
 * added without its words.
 */
export const OAUTH_CONNECT_FAILURE_SUMMARIES: Record<OAuthConnectFailureCode, string> = {
  start_failed: "the sign-in could not start",
  session_expired: "it expired before the code was pasted (a sign-in lasts 10 minutes)",
  session_restarted: "Player One restarted between starting the sign-in and pasting the code",
  session_used: "that sign-in had already been used",
  missing_input: "no code was pasted",
  provider_error: "the provider's sign-in page returned an error",
  state_mismatch: "the pasted address belonged to a different sign-in",
  exchange_unreachable: "Player One could not reach the provider to finish the sign-in",
  exchange_rejected: "the provider did not accept the code",
  incomplete_tokens: "the provider's answer was missing the sign-in tokens",
  write_failed: "Player One could not save the new sign-in",
  other_account: "the browser signed in as a different account that is already connected",
  internal_error: "Player One hit an internal error finishing the sign-in",
};
