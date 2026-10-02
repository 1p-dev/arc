/**
 * Throttles `/api/auth/login`, the one Easy route a stranger on the internet
 * can reach with nothing but a guess.
 *
 * Wrong passwords are counted per address AND account: ten in fifteen minutes
 * from one address against one username, and that address is refused for that
 * username until the fifteen minutes are up. The check comes before the
 * password is hashed, so a refused guess costs nothing. Only wrong passwords
 * count: a right one clears the count, and the same person signing in from any
 * other address is untouched.
 *
 * The wrong password is counted in the same synchronous step as the check,
 * before the hash is awaited (the pattern `backup/reauth.ts` uses), so a burst
 * sent in parallel cannot all pass the check while the first ones are still
 * hashing; a right password then takes its own count back off.
 *
 * Every attempt also waits for one of a few hashing slots. Each check is a
 * salted scrypt on libuv's small shared thread pool (four threads by default),
 * which the file system and DNS use too, and a flood of guesses spread over
 * many addresses or made-up usernames (an unknown username hashes a dummy so
 * its timing matches) would otherwise take every thread. A sign-in with nothing
 * else hashing takes a slot at once; past a short queue an attempt is turned
 * away as busy rather than queued without bound.
 */

import { createHash } from "node:crypto";
import { createAuthRateLimiter, normalizeRateLimitClientIp } from "./auth-rate-limit.js";

/** Wrong passwords one address may try against one account in the window. */
export const LOGIN_MAX_FAILURES = 10;
/** The window, and how long the refusal holds once the limit is reached. */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Password checks hashing at once; the rest of libuv's pool stays free. */
export const LOGIN_MAX_CONCURRENT_VERIFICATIONS = 2;
/** Attempts that may wait for a hashing slot before new ones are turned away. */
export const LOGIN_MAX_QUEUED_VERIFICATIONS = 32;

export type LoginAttemptDecision =
  | { kind: "allowed"; attempt: LoginAttempt }
  | { kind: "throttled"; retryAfterMs: number }
  | { kind: "busy" };

/** One admitted attempt. */
export interface LoginAttempt {
  /** Runs the password check while holding a hashing slot. */
  verify<T>(check: () => Promise<T>): Promise<T>;
  /** The password was right: forget this address's wrong ones for this account. */
  succeeded(): void;
}

export interface LoginThrottle {
  /** Decides, synchronously, whether this attempt may go on to the password check. */
  admit(params: { clientIp: string | undefined; username: string }): LoginAttemptDecision;
  dispose(): void;
}

export type LoginThrottleOptions = {
  maxFailures?: number;
  windowMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
};

/**
 * The account half of a key. The username is hashed so the key stays short
 * whatever a caller sends (the body allows 64 KiB) and no username sits in the
 * limiter's memory; it is lowercased first, as the auth service matches it.
 */
function accountKey(username: string): string {
  return createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, 32);
}

export function createLoginThrottle(options: LoginThrottleOptions = {}): LoginThrottle {
  const windowMs = options.windowMs ?? LOGIN_FAILURE_WINDOW_MS;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? LOGIN_MAX_CONCURRENT_VERIFICATIONS);
  const maxQueued = Math.max(0, options.maxQueued ?? LOGIN_MAX_QUEUED_VERIFICATIONS);
  // Loopback is NOT exempt: a tunnel or a proxy on the same host that the
  // gateway does not trust makes every visitor look like loopback, and those
  // visitors are exactly the strangers this is for.
  const failures = createAuthRateLimiter({
    maxAttempts: options.maxFailures ?? LOGIN_MAX_FAILURES,
    windowMs,
    lockoutMs: windowMs,
    exemptLoopback: false,
  });

  let active = 0;
  const waiting: Array<() => void> = [];

  function acquire(): Promise<void> {
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiting.push(() => {
        active += 1;
        resolve();
      });
    });
  }

  function release(): void {
    active -= 1;
    waiting.shift()?.();
  }

  return {
    admit({ clientIp, username }) {
      const subject = { identity: `${normalizeRateLimitClientIp(clientIp)}|${accountKey(username)}` };
      const check = failures.check(subject);
      if (!check.allowed) {
        return { kind: "throttled", retryAfterMs: check.retryAfterMs || windowMs };
      }
      if (active >= maxConcurrent && waiting.length >= maxQueued) {
        return { kind: "busy" };
      }
      // Counted now, before the hash is awaited; a right password takes it back.
      failures.recordFailure(subject);
      return {
        kind: "allowed",
        attempt: {
          async verify(check) {
            await acquire();
            try {
              return await check();
            } finally {
              release();
            }
          },
          succeeded() {
            failures.reset(subject);
          },
        },
      };
    },
    dispose() {
      failures.dispose();
    },
  };
}
