/**
 * The ONE always-on guard the open endpoint has: per client address.
 *
 * Every accepted message on a public link is a model turn the operator pays
 * for, and the caller is anybody. So before the endpoint is lit there is one
 * flood guard, keyed on the address a trusted proxy vouched for
 * (`http/client-address.ts`, the platform's own resolver), with two halves:
 *
 *   sends      ACCEPTED messages a minute from one address. A person typing
 *              never meets it; past it the address waits a minute.
 *   streams    replies held open at once from one address, which bounds the
 *              transcript polls a stranger can keep running.
 *
 * THE SAME RULE AS EVERY LIMITER THIS ROUND. Asking spends nothing; a send is
 * recorded ONCE, at the acceptance point, after every refusal; and nothing
 * ever resets a bucket, so a refusal neither costs a slot nor clears one.
 *
 * WHAT IT IS NOT. The design's other always-on guards (per conversation and
 * per publication a minute, new conversations per address, concurrent
 * conversations, the stream deadline, the round-trip ceiling, the open lane)
 * are NOT built; their numbers sit in `A2A_OPEN_DEFAULT_CAPS` with no reader.
 *
 * AND IT IS ONLY AS GOOD AS THE PROXY CONFIGURATION. Behind a reverse proxy
 * that `gateway.trustedProxies` does not list, the socket peer IS the proxy
 * and every visitor shares one bucket. The resolver is honest about that; an
 * operator has to list their proxy for this guard to be per visitor.
 *
 * The sends half is the existing limiter (`gateway/auth-rate-limit.ts`), used
 * as a counter of accepted sends rather than of failures: `recordFailure` is
 * its "count one", and a full window locks the address out for one window.
 */

import {
  createAuthRateLimiter,
  type AuthRateLimiter,
  type RateLimitSubject,
} from "../../gateway/auth-rate-limit.js";

/** Accepted sends a minute from one address. An office is one address. */
export const A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS = 60;

const SCOPE = "a2a-open-send";
const WINDOW_MS = 60_000;

// Built on first use, never at module scope: the limiter starts an interval.
let sends: AuthRateLimiter | null = null;
const streams = new Map<string, number>();

function sendLimiter(): AuthRateLimiter {
  // Loopback is NOT exempt: on this route loopback is the proxy in front of a
  // stranger, never a local operator.
  sends ??= createAuthRateLimiter({
    maxAttempts: A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS,
    windowMs: WINDOW_MS,
    lockoutMs: WINDOW_MS,
    exemptLoopback: false,
  });
  return sends;
}

/** One request's view of the guard, bound to its vouched address. */
export type A2aOpenFloodGuard = {
  /** May this address send now? Asks, never spends. */
  maySend: () => boolean;
  /** One ACCEPTED send. Called once, at the acceptance point. */
  recordAcceptedSend: () => void;
  /** Take a stream slot, or null at the cap. The release is idempotent. */
  holdStream: (limit: number) => (() => void) | null;
};

export function a2aOpenFloodGuardFor(subject: RateLimitSubject): A2aOpenFloodGuard {
  const streamKey = typeof subject === "object" ? `id:${subject.identity}` : (subject ?? "unknown");
  return {
    maySend: () => sendLimiter().check(subject, SCOPE).allowed,
    recordAcceptedSend: () => sendLimiter().recordFailure(subject, SCOPE),
    holdStream: (limit) => {
      const held = streams.get(streamKey) ?? 0;
      if (held >= limit) {
        return null;
      }
      streams.set(streamKey, held + 1);
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const remaining = (streams.get(streamKey) ?? 1) - 1;
        if (remaining > 0) {
          streams.set(streamKey, remaining);
        } else {
          streams.delete(streamKey);
        }
      };
    },
  };
}

export function resetA2aOpenFloodGuardForTests(): void {
  sends?.dispose();
  sends = null;
  streams.clear();
}
