/**
 * What one address may cost this instance on an UNAUTHENTICATED A2A route, in
 * a minute.
 *
 * ONE OWNER FOR THREE ROUTES. The pairing endpoints, the protocol card and now
 * the share card are all reached by strangers by construction -- a peer has no
 * operator token and never will -- and all three want the same bound for the
 * same reason. This was written out twice before the share card needed it a
 * third time, and a third copy of the numbers is a third chance for one of them
 * to drift away from the measurement it came from.
 *
 * THE COUNTER IS THE ADDRESS AND NOT THE KEY, because a key costs a stranger
 * nothing: the review of chunks B and C measured thirty freshly minted keypairs
 * writing thirty rows in 429 ms. `exemptLoopback` is off, which is the one
 * deliberate difference from every other user of this limiter: loopback here is
 * not a local operator, it is a peer or the proxy in front of one. THE COST OF
 * THAT: an instance behind a reverse proxy that does not set a forwarding
 * header sees every peer as one address, so a noisy peer slows the rest. That
 * is the right way round -- the alternative is no bound at all -- and it is why
 * the window is a minute rather than an hour.
 *
 * EACH ROUTE KEEPS ITS OWN SCOPE, so a stranger probing share links does not
 * spend a paired peer's allowance on the protocol route, and the two cannot be
 * used to measure one another.
 */

import type { IncomingMessage } from "node:http";
import { createAuthRateLimiter, type AuthRateLimiter } from "../../gateway/auth-rate-limit.js";

/** Ten a minute, then a minute in the corner. */
const PEER_RATE_LIMIT = { maxAttempts: 10, windowMs: 60_000, lockoutMs: 60_000 } as const;

/** The scopes, named here so no route invents a fourth by typo. */
export const A2A_PEER_RATE_LIMIT_SCOPES = {
  pairing: "a2a-pairing",
  protocol: "a2a-protocol",
  share: "a2a-share",
} as const;

export type A2aPeerRateLimitScope =
  (typeof A2A_PEER_RATE_LIMIT_SCOPES)[keyof typeof A2A_PEER_RATE_LIMIT_SCOPES];

// Built on first use, never at module scope: the limiter starts an interval.
let limiter: AuthRateLimiter | null = null;

export function a2aPeerRateLimiter(): AuthRateLimiter {
  limiter ??= createAuthRateLimiter({ ...PEER_RATE_LIMIT, exemptLoopback: false });
  return limiter;
}

/** How many seconds a refused caller is told to wait. */
export type A2aPeerRateVerdict = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Ask whether this caller may proceed, WITHOUT charging for it.
 *
 * Separate from charging because the two routes differ on when the cost is
 * incurred and both are right: on the pairing route every request is charged,
 * because there the WRITE is the cost and a successful probe is the expensive
 * one; on the protocol route an authorised request RESETS the counter, because
 * a caller past the grant check is not a stranger and a real conversation sends
 * many messages.
 */
export function checkA2aPeerRateLimit(req: IncomingMessage, scope: A2aPeerRateLimitScope): A2aPeerRateVerdict {
  const verdict = a2aPeerRateLimiter().check(req.socket?.remoteAddress, scope);
  return verdict.allowed
    ? { allowed: true }
    : { allowed: false, retryAfterSeconds: Math.ceil(verdict.retryAfterMs / 1000) };
}

/** Charge one attempt to this caller's address. */
export function chargeA2aPeerRateLimit(req: IncomingMessage, scope: A2aPeerRateLimitScope): void {
  a2aPeerRateLimiter().recordFailure(req.socket?.remoteAddress, scope);
}

/** Give this caller its allowance back. Only for a caller that proved a grant. */
export function resetA2aPeerRateLimit(req: IncomingMessage, scope: A2aPeerRateLimitScope): void {
  a2aPeerRateLimiter().reset(req.socket?.remoteAddress, scope);
}

/** For a test that wants the next case to start from an empty counter. */
export function resetA2aPeerRateLimitsForTests(): void {
  limiter?.dispose();
  limiter = null;
}
