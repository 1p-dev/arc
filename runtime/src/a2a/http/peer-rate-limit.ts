/**
 * What one address may cost this instance on an UNAUTHENTICATED A2A route, in
 * a minute.
 *
 * ONE OWNER, AND IT DOES NOT YET OWN ALL THREE. The pairing endpoints, the
 * protocol route and the share card are all reached by strangers by
 * construction -- a peer has no operator token and never will -- and all three
 * want the same bound for the same reason. The numbers were written out twice
 * before the share card needed them a third time, so they moved here and
 * `pairing-route.ts` and this route's own callers import them.
 *
 * `http/protocol-route.ts` STILL HAS ITS OWN COPY, deliberately: that file is
 * being changed by another lane this round and a merge conflict over a limiter
 * is a worse outcome than one more week of a duplicated constant. Its scope
 * string is named below so the move is a deletion rather than a decision, and
 * its own reason for charging on failure rather than on arrival is written in
 * that file.
 *
 * THE COUNTER IS THE ADDRESS AND NOT THE KEY, because a key costs a stranger
 * nothing: the review of chunks B and C measured thirty freshly minted keypairs
 * writing thirty rows in 429 ms. `exemptLoopback` is off, which is the one
 * deliberate difference from every other user of this limiter: loopback here is
 * not a local operator, it is a peer or the proxy in front of one, and the
 * window is a minute rather than an hour for the same reason.
 *
 * AND THE ADDRESS IS THE VOUCHED ONE, not the socket peer. Keying on the socket
 * put every caller in the world into one bucket on an instance behind a reverse
 * proxy -- both of the operator's are -- so ten deliberately bad requests from
 * anywhere took pairing offline for everybody, from an unauthenticated
 * position. Found by the independent review of section 02 chunk B and fixed by
 * `{02x}` in `client-address.ts`, which asks the platform's own resolver. It is
 * applied HERE rather than at each call site, so a route cannot forget to ask.
 *
 * EACH ROUTE KEEPS ITS OWN SCOPE, so a stranger probing share links does not
 * spend a paired peer's allowance on the protocol route, and the two cannot be
 * used to measure one another.
 */

import type { IncomingMessage } from "node:http";
import { createAuthRateLimiter, type AuthRateLimiter } from "../../gateway/auth-rate-limit.js";
import { resolveA2aClientAddress } from "./client-address.js";

/** Ten a minute, then a minute in the corner. */
const PEER_RATE_LIMIT = { maxAttempts: 10, windowMs: 60_000, lockoutMs: 60_000 } as const;

/** The scopes, named here so no route invents a fourth by typo. */
export const A2A_PEER_RATE_LIMIT_SCOPES = {
  pairing: "a2a-pairing",
  protocol: "a2a-protocol",
  share: "a2a-share",
  // The sharing round's link and member routes (private-repo/1p/plans/shared-documents/ D1).
  shareJoin: "a2a-share-join",
  shareMember: "a2a-share-member",
  // A read-only copy's page: an unknown, ended or rotated token (`sharing/readonly/route.ts`).
  shareRead: "a2a-share-read-miss",
} as const;

export type A2aPeerRateLimitScope = (typeof A2A_PEER_RATE_LIMIT_SCOPES)[keyof typeof A2A_PEER_RATE_LIMIT_SCOPES];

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
  const verdict = a2aPeerRateLimiter().check(resolveA2aClientAddress(req), scope);
  return verdict.allowed
    ? { allowed: true }
    : { allowed: false, retryAfterSeconds: Math.ceil(verdict.retryAfterMs / 1000) };
}

/** Charge one attempt to this caller's address. */
export function chargeA2aPeerRateLimit(req: IncomingMessage, scope: A2aPeerRateLimitScope): void {
  a2aPeerRateLimiter().recordFailure(resolveA2aClientAddress(req), scope);
}

/**
 * What one AUTHENTICATED key may cost this instance in a minute, per scope:
 * an approved share member's accepted requests (finding 8 of the sharing
 * design review: the address limiter charges refusals only, so one member
 * could flood the transcript and every operator connection), and an asker's
 * signed asks on the join route. Keyed by the signer's key id as an identity,
 * never as an address, so it neither shares a bucket with a stranger nor with
 * another key.
 */
export const A2A_KEY_RATE_LIMIT_SCOPES = {
  shareMember: "a2a-share-member",
  shareAsk: "a2a-share-ask",
} as const;

export type A2aKeyRateLimitScope = (typeof A2A_KEY_RATE_LIMIT_SCOPES)[keyof typeof A2A_KEY_RATE_LIMIT_SCOPES];

const KEY_RATE_LIMITS: Record<A2aKeyRateLimitScope, { maxAttempts: number; windowMs: number; lockoutMs: number }> = {
  "a2a-share-member": { maxAttempts: 60, windowMs: 60_000, lockoutMs: 60_000 },
  "a2a-share-ask": { maxAttempts: 10, windowMs: 60_000, lockoutMs: 60_000 },
};

const keyLimiters = new Map<A2aKeyRateLimitScope, AuthRateLimiter>();

function keyLimiter(scope: A2aKeyRateLimitScope): AuthRateLimiter {
  let found = keyLimiters.get(scope);
  if (!found) {
    found = createAuthRateLimiter({ ...KEY_RATE_LIMITS[scope], exemptLoopback: false });
    keyLimiters.set(scope, found);
  }
  return found;
}

/** Whether this key may proceed in this scope, without charging. */
export function checkA2aKeyRateLimit(keyId: string, scope: A2aKeyRateLimitScope): A2aPeerRateVerdict {
  const verdict = keyLimiter(scope).check({ identity: `key:${keyId}` }, scope);
  return verdict.allowed
    ? { allowed: true }
    : { allowed: false, retryAfterSeconds: Math.ceil(verdict.retryAfterMs / 1000) };
}

/** Charge one request to this key in this scope. */
export function chargeA2aKeyRateLimit(keyId: string, scope: A2aKeyRateLimitScope): void {
  keyLimiter(scope).recordFailure({ identity: `key:${keyId}` }, scope);
}

/** For a test that wants the next case to start from an empty counter. */
export function resetA2aPeerRateLimitsForTests(): void {
  limiter?.dispose();
  limiter = null;
  for (const found of keyLimiters.values()) {
    found.dispose();
  }
  keyLimiters.clear();
}
