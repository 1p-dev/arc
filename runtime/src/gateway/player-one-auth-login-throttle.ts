/**
 * Watches `/api/auth/login`, the one Player One route a stranger on the internet can
 * reach with nothing but a guess, and can refuse guessing there.
 *
 * Wrong passwords are counted per address AND account: ten in fifteen minutes
 * from one address against one username reaches the limit for that address and
 * username until the fifteen minutes are up. Only wrong passwords count: a
 * right one clears the count, and the same person signing in from any other
 * address is untouched.
 *
 * WHAT HAPPENS AT THE LIMIT DEPENDS ON THE MODE, AND THE DEFAULT REFUSES
 * NOTHING. A lockout is only as good as the address it counts. Where every
 * visitor reaches the gateway through one address -- a same-host tunnel, so
 * all of them are loopback, or a proxy the gateway does not trust, or one that
 * does not say who the visitor is -- an outsider's ten guesses would lock the
 * operator out, as often as they liked. So:
 * - `warn` (the default): nothing is refused or delayed. Reaching the limit
 *   writes one log line naming a hash of the account, how the address was
 *   resolved and a running count, never the address or the username.
 * - `enforce`: as `warn`, and a further attempt is refused (429) before its
 *   password is hashed, but only for an address the gateway saw directly or
 *   was told by a trusted proxy. A loopback address, or one behind a proxy the
 *   gateway does not trust or that did not name the visitor, is never refused.
 * - `off`: nothing is counted or logged.
 *
 * The wrong password is counted in the same synchronous step as the check,
 * before the hash is awaited (the pattern `backup/reauth.ts` uses), so a burst
 * sent in parallel cannot all pass the check while the first ones are still
 * hashing; a right password then takes its own count back off.
 *
 * In every mode each attempt also waits for one of a few hashing slots. Each
 * check is a salted scrypt on libuv's small shared thread pool (four threads by
 * default), which the file system and DNS use too, and a flood of guesses
 * spread over many addresses or made-up usernames (an unknown username hashes a
 * dummy so its timing matches) would otherwise take every thread. A sign-in
 * with nothing else hashing takes a slot at once, and the queue is long enough
 * that no real burst of people signing in is turned away.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { logWarn } from "../logger.js";
import { createAuthRateLimiter, normalizeRateLimitClientIp } from "./auth-rate-limit.js";
import { isLoopbackAddress, isTrustedProxyAddress, resolveRequestClientIp } from "./net.js";

/** Wrong passwords one address may try against one account in the window. */
export const LOGIN_MAX_FAILURES = 10;
/** The window, and how long the limit holds once reached. */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Password checks hashing at once; the rest of libuv's pool stays free. */
export const LOGIN_MAX_CONCURRENT_VERIFICATIONS = 2;
/** Attempts that may wait for a hashing slot before new ones are turned away. */
export const LOGIN_MAX_QUEUED_VERIFICATIONS = 256;
/** The environment variable that sets the mode. */
export const LOGIN_THROTTLE_MODE_ENV = "PLAYER_ONE_LOGIN_THROTTLE";

export type LoginThrottleMode = "off" | "warn" | "enforce";
export const DEFAULT_LOGIN_THROTTLE_MODE: LoginThrottleMode = "warn";

/**
 * How the visitor's address was learned.
 * - `direct`: the socket's own peer, not loopback, with no proxy in between.
 * - `trusted-proxy`: named by a proxy listed in `gateway.trustedProxies`.
 * - `loopback`: the peer is this host; a same-host tunnel or proxy looks like
 *   this for every visitor.
 * - `untrusted-proxy`: the request came through a proxy and the visitor's own
 *   address is not known: the proxy is not trusted (the socket is not listed
 *   but the request carries forwarding headers), or a trusted one did not name
 *   the visitor, or there is no address at all.
 */
export type LoginAddressSource = "direct" | "trusted-proxy" | "loopback" | "untrusted-proxy";

export type LoginClient = { address: string | undefined; via: LoginAddressSource };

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
  /** The password was wrong: note it if this one reached the limit. */
  failed(): void;
}

export interface LoginThrottle {
  readonly mode: LoginThrottleMode;
  /** Decides, synchronously, whether this attempt may go on to the password check. */
  admit(params: { client: LoginClient; username: string }): LoginAttemptDecision;
  dispose(): void;
}

export type LoginThrottleOptions = {
  mode?: LoginThrottleMode;
  maxFailures?: number;
  windowMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  /** Where the limit-reached line goes; the gateway log by default. */
  log?: (line: string) => void;
};

/** Reads a mode setting; anything unrecognised is the default. */
export function parseLoginThrottleMode(value: string | undefined): LoginThrottleMode {
  const normalized = value?.trim().toLowerCase();
  return normalized === "off" || normalized === "warn" || normalized === "enforce"
    ? normalized
    : DEFAULT_LOGIN_THROTTLE_MODE;
}

function hasForwardingHeader(req: IncomingMessage): boolean {
  const headers = req.headers ?? {};
  return Boolean(headers["x-forwarded-for"] || headers["x-real-ip"] || headers.forwarded);
}

/** The visitor's address and how it was learned, through the gateway's trusted proxies. */
export function resolveLoginClient(
  req: IncomingMessage,
  clientIpConfig: { trustedProxies?: string[]; allowRealIpFallback?: boolean } = {},
): LoginClient {
  const peer = req.socket?.remoteAddress;
  if (!peer) {
    return { address: undefined, via: "untrusted-proxy" };
  }
  const trustedProxies = clientIpConfig.trustedProxies ?? [];
  if (isTrustedProxyAddress(peer, trustedProxies)) {
    const named = resolveRequestClientIp(req, trustedProxies, clientIpConfig.allowRealIpFallback === true);
    if (!named) {
      return { address: peer, via: "untrusted-proxy" };
    }
    return { address: named, via: isLoopbackAddress(named) ? "loopback" : "trusted-proxy" };
  }
  if (isLoopbackAddress(peer)) {
    return { address: peer, via: "loopback" };
  }
  return { address: peer, via: hasForwardingHeader(req) ? "untrusted-proxy" : "direct" };
}

/**
 * The account half of a key, and the name the log uses for an account. The
 * username is hashed so the key stays short whatever a caller sends (the body
 * allows 64 KiB) and no username sits in memory or in the log; it is
 * lowercased first, as the auth service matches it.
 */
function accountHash(username: string): string {
  return createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, 16);
}

export function createLoginThrottle(options: LoginThrottleOptions = {}): LoginThrottle {
  const mode = options.mode ?? DEFAULT_LOGIN_THROTTLE_MODE;
  const maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
  const windowMs = options.windowMs ?? LOGIN_FAILURE_WINDOW_MS;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? LOGIN_MAX_CONCURRENT_VERIFICATIONS);
  const maxQueued = Math.max(0, options.maxQueued ?? LOGIN_MAX_QUEUED_VERIFICATIONS);
  const log = options.log ?? ((line: string) => logWarn(line));
  // Loopback is not exempt from COUNTING: a same-host tunnel makes every
  // visitor look like loopback, and the log is how the operator sees that.
  const failures = createAuthRateLimiter({
    maxAttempts: maxFailures,
    windowMs,
    lockoutMs: windowMs,
    exemptLoopback: false,
  });
  /** Keys whose limit has been logged, until that limit lapses: one line per limit reached. */
  const logged = new Map<string, number>();
  let limitsReached = 0;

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

  async function verify<T>(check: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await check();
    } finally {
      release();
    }
  }

  const uncounted: LoginAttempt = { verify, succeeded() {}, failed() {} };

  function noteLimit(key: string, account: string, client: LoginClient, enforced: boolean): void {
    const now = Date.now();
    const state = failures.check({ identity: key });
    if (state.allowed || (logged.get(key) ?? 0) > now) {
      return;
    }
    if (logged.size >= 1000) {
      for (const [loggedKey, until] of logged) {
        if (until <= now) {
          logged.delete(loggedKey);
        }
      }
    }
    logged.set(key, now + state.retryAfterMs);
    limitsReached += 1;
    log(
      `[auth] sign-in ${enforced ? "locked" : "would lock"}: account ${account} via ${client.via}, ` +
        `${maxFailures} wrong passwords in ${Math.round(windowMs / 60_000)} min ` +
        `(mode ${mode}; limits reached since start: ${limitsReached})`,
    );
  }

  return {
    mode,
    admit({ client, username }) {
      const busy = active >= maxConcurrent && waiting.length >= maxQueued;
      if (mode === "off") {
        return busy ? { kind: "busy" } : { kind: "allowed", attempt: uncounted };
      }
      const account = accountHash(username);
      const key = `${normalizeRateLimitClientIp(client.address)}|${account}`;
      const subject = { identity: key };
      const enforced = mode === "enforce" && (client.via === "direct" || client.via === "trusted-proxy");
      const state = failures.check(subject);
      if (!state.allowed && enforced) {
        return { kind: "throttled", retryAfterMs: state.retryAfterMs || windowMs };
      }
      if (busy) {
        return { kind: "busy" };
      }
      // Counted now, before the hash is awaited; a right password takes it back.
      failures.recordFailure(subject);
      return {
        kind: "allowed",
        attempt: {
          verify,
          succeeded() {
            failures.reset(subject);
          },
          failed() {
            noteLimit(key, account, client, enforced);
          },
        },
      };
    },
    dispose() {
      failures.dispose();
      logged.clear();
    },
  };
}
