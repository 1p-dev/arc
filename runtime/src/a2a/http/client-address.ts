/**
 * Who an A2A request came from, as a key a rate-limit bucket may be kept under.
 *
 * WHY IT IS NOT `req.socket.remoteAddress`. Both A2A routes keyed their limiter
 * on the socket peer, and both of the operator's instances run behind Traefik,
 * so every caller in the world shared one bucket: ten deliberately bad requests
 * from anywhere put that bucket into a sixty-second lockout and every paired
 * peer's message was refused 429 before its signature was looked at, from an
 * unauthenticated position, at ten requests a minute. Found by the independent
 * review of section 02 chunk B (F2).
 *
 * ONE RESOLVER, AND IT IS THE PLATFORM'S. `gateway/net.ts` already owns "which
 * address is this caller, given who we trust to tell us": `resolveClientIp`
 * walks `x-forwarded-for` right to left for the first hop that is not a trusted
 * proxy, matches the configured list by CIDR, and FAILS CLOSED when the request
 * came through a trusted proxy that sent nothing usable. `gateway/server-http.ts`
 * already keys its own limiter on exactly that. Writing a second resolver here,
 * or bolting a client-address arm onto the URL reconstruction in
 * `infra/net/forwarded-request-url.ts`, would have made two owners of one fact,
 * and the second one is always the one that goes stale.
 *
 * The trusted proxies are `gateway.trustedProxies`, the same configuration
 * every other forwarded-address decision in the runtime reads. An instance with
 * none configured is unchanged: the socket peer IS the caller.
 */

import type { IncomingMessage } from "node:http";
import { normalizeRateLimitClientIp, type RateLimitSubject } from "../../gateway/auth-rate-limit.js";
import { resolveRequestClientIp } from "../../gateway/net.js";
import { loadConfig } from "../../config/config.js";

/**
 * The key for a caller whose address a trusted proxy did not vouch for.
 *
 * Only reachable on a MISCONFIGURED proxy: the resolver returns nothing when
 * the request came from a trusted proxy address and carried no usable
 * `x-forwarded-for`, and the honest answer is that we do not know who this is.
 * Such callers share one bucket, which fails closed -- they can lock each other
 * out and nobody else -- rather than being keyed on the proxy, which is the
 * shared bucket the finding was about.
 *
 * AN IDENTITY, NOT A STRING THAT LOOKS LIKE ONE. It was the literal
 * `"proxy-unvouched"`, which the limiter resolved as an address, failed to
 * read, and filed under `"unknown"` -- the same bucket every paired peer's key
 * also collapsed into. The bucket is now named rather than arrived at.
 */
const UNVOUCHED_CLIENT_SUBJECT: RateLimitSubject = { identity: "proxy-unvouched" };

export function resolveA2aClientAddress(req: IncomingMessage): RateLimitSubject {
  try {
    const gateway = loadConfig().gateway;
    const trustedProxies = Array.isArray(gateway?.trustedProxies) ? gateway.trustedProxies : [];
    const resolved = resolveRequestClientIp(req, trustedProxies, gateway?.allowRealIpFallback === true);
    if (resolved) {
      return normalizeRateLimitClientIp(resolved);
    }
    return trustedProxies.length > 0 ? UNVOUCHED_CLIENT_SUBJECT : normalizeRateLimitClientIp(req.socket?.remoteAddress);
  } catch {
    // A route must still be able to refuse when the config cannot be read, and
    // the socket peer is the only fact left. Narrower than the old behaviour
    // rather than wider: it is reached only when `loadConfig` itself throws.
    return normalizeRateLimitClientIp(req.socket?.remoteAddress);
  }
}

/**
 * The key an AUTHENTICATED peer's own failures are counted under.
 *
 * A peer that got past the signature and the grant is not a stranger, and it
 * must not share a bucket with one in either direction: a stranger's failures
 * cannot lock it out, and its own successful traffic cannot clear a counter a
 * stranger contributed to. Its key is its peer id, which is this instance's own
 * row for the key the request was signed with, never anything off the wire.
 *
 * AN IDENTITY, AND THAT IS THE WHOLE POINT. This returned the plain string
 * `peer:<uuid>`, and every key the limiter takes used to be resolved as an
 * address: a uuid is not one, so it normalised to the literal `"unknown"` and
 * EVERY peer on the instance shared that single bucket. One peer's ten
 * refusals locked out every other peer, and any peer's success cleared the lot
 * -- both directions of the defect F2 was raised for, one layer down, and
 * invisible because no case ever drove two peers. Found by the independent
 * re-review of chunk B (R1). The limiter now takes an identity as itself.
 */
export function a2aPeerRateLimitKey(peerId: string): RateLimitSubject {
  return { identity: `peer:${peerId}` };
}
