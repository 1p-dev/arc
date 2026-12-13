/**
 * Watches `/api/auth/login` and `/api/auth/device-exchange`, the public
 * Player One auth routes a stranger on the internet can reach without a
 * session, and rate-limits guessing and floods there.
 *
 * On `/api/auth/login`, wrong passwords are counted per address AND account:
 * ten in fifteen minutes from one address against one username reaches the
 * limit for that address and username until the fifteen minutes are up. Only
 * wrong passwords count: a right one clears the count, and the same person
 * signing in from any other address is untouched.
 *
 * WHAT HAPPENS AT THE LIMIT DEPENDS ON THE MODE. A lockout is only as good as
 * the address it counts. Where every visitor reaches the gateway through one
 * address -- a same-host tunnel, so all of them are loopback, or a proxy the
 * gateway does not trust, or one that does not say who the visitor is -- an
 * outsider's guesses would lock the operator out, as often as they liked. So:
 * - `enforce` (the default): reaching the limit writes one log line naming a
 *   per-install keyed hash of the account, how the address was resolved and a
 *   running count (never the address or username), and refuses further
 *   attempts (429) before hashing, but only for an address the gateway saw
 *   directly or was told by a trusted proxy. A loopback address, or one behind
 *   a proxy the gateway does not trust or that did not name the visitor, is
 *   never refused.
 * - `warn`: nothing is refused or delayed; reaching the limit only logs. Set
 *   `PLAYER_ONE_LOGIN_THROTTLE=warn` to loosen enforcement.
 * - `off`: nothing is counted or logged. Set `PLAYER_ONE_LOGIN_THROTTLE=off`
 *   to disable throttling.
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

import { createHmac, randomBytes } from "node:crypto";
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

/** Non-pending `/api/auth/device-exchange` requests one address may make per window (`202 pending` polls are uncounted). */
export const DEVICE_EXCHANGE_MAX_REQUESTS = 60;
/** Request-rate window for `/api/auth/device-exchange`. */
export const DEVICE_EXCHANGE_REQUEST_WINDOW_MS = 60 * 1000;
/** Failed `/api/auth/device-exchange` attempts one address may make in the failure window. */
export const DEVICE_EXCHANGE_MAX_FAILURES = 10;
/** Sliding window for counting failed `/api/auth/device-exchange` attempts. */
export const DEVICE_EXCHANGE_FAILURE_WINDOW_MS = 60 * 1000;
/** Lockout duration after an address hits the `/api/auth/device-exchange` failure limit. */
export const DEVICE_EXCHANGE_FAILURE_LOCKOUT_MS = 5 * 60 * 1000;

export type LoginThrottleMode = "off" | "warn" | "enforce";
export const DEFAULT_LOGIN_THROTTLE_MODE: LoginThrottleMode = "enforce";

const ACCOUNT_HASH_KEY_DOMAIN = "player-one:login-account-hash:v1";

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
  /** Keyed hash of a username for audit and throttle logs (never reversible from a wordlist). */
  hashAccount(username: string): string;
  dispose(): void;
}

export type LoginThrottleOptions = {
  mode?: LoginThrottleMode;
  maxFailures?: number;
  windowMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  /**
   * Per-install secret used to derive the HMAC key for hashed account IDs in
   * logs. When omitted, a fresh random key is generated for this instance.
   */
  accountHashSecret?: string | Buffer;
  /** Where the limit-reached line goes; the gateway log by default. */
  log?: (line: string) => void;
};

export type DeviceExchangeAttemptDecision =
  | { kind: "allowed"; attempt: DeviceExchangeAttempt }
  | { kind: "throttled"; retryAfterMs: number; reason: "failures" | "rate" };

export interface DeviceExchangeAttempt {
  /** Redemption succeeded (200): clear failed-attempt counts for this address. */
  succeeded(): void;
  /** Redemption failed (400): record a failure and note if the limit was reached. */
  failed(): void;
  /** Redemption is pending approval (202): neither a failure nor a failure reset. */
  pending(): void;
}

export interface DeviceExchangeThrottle {
  readonly mode: LoginThrottleMode;
  admit(params: { client: LoginClient }): DeviceExchangeAttemptDecision;
  dispose(): void;
}

export type DeviceExchangeThrottleOptions = {
  mode?: LoginThrottleMode;
  maxRequests?: number;
  requestWindowMs?: number;
  maxFailures?: number;
  failureWindowMs?: number;
  failureLockoutMs?: number;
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

function deriveAccountHashKey(secret: string | Buffer | undefined): Buffer {
  if (secret !== undefined && (typeof secret === "string" ? secret.length > 0 : secret.byteLength > 0)) {
    return createHmac("sha256", secret).update(ACCOUNT_HASH_KEY_DOMAIN).digest();
  }
  return randomBytes(32);
}

/**
 * The account half of a key, and the name the log uses for an account. The
 * username is keyed-hashed (HMAC-SHA256) so the key stays short whatever a
 * caller sends (the body allows 64 KiB), no username sits in memory or in the
 * log, and a short username list cannot reverse the logged identifier; it is
 * lowercased first, as the auth service matches it.
 */
function accountHash(username: string, key: Buffer): string {
  return createHmac("sha256", key).update(username.toLowerCase()).digest("hex").slice(0, 16);
}

export function createLoginThrottle(options: LoginThrottleOptions = {}): LoginThrottle {
  const mode = options.mode ?? DEFAULT_LOGIN_THROTTLE_MODE;
  const maxFailures = options.maxFailures ?? LOGIN_MAX_FAILURES;
  const windowMs = options.windowMs ?? LOGIN_FAILURE_WINDOW_MS;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? LOGIN_MAX_CONCURRENT_VERIFICATIONS);
  const maxQueued = Math.max(0, options.maxQueued ?? LOGIN_MAX_QUEUED_VERIFICATIONS);
  const log = options.log ?? ((line: string) => logWarn(line));
  const hashKey = deriveAccountHashKey(options.accountHashSecret);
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
    hashAccount(username: string): string {
      return accountHash(username, hashKey);
    },
    admit({ client, username }) {
      const busy = active >= maxConcurrent && waiting.length >= maxQueued;
      if (mode === "off") {
        return busy ? { kind: "busy" } : { kind: "allowed", attempt: uncounted };
      }
      const account = accountHash(username, hashKey);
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

/**
 * Per-IP rate limit for `/api/auth/device-exchange`.
 *
 * Uses two independent sliding-window buckets per visitor IP:
 * - A request-rate bucket (default 60/min) charged on completed or failed
 *   exchanges (`200` / `400`). Valid `202 pending` phone QR polls are NOT
 *   counted, because only a holder of a valid code and PKCE verifier reaches
 *   pending and two phones signing in from one home/office address would
 *   otherwise hit ~60 polls/min and abort.
 * - A failed-attempt bucket (default 10 failed `400` attempts/min -> 5 min
 *   lockout) that stops code/verifier guessing without penalising `202 pending`
 *   polls.
 *
 * Enforces only on `direct` and `trusted-proxy` addresses, matching the sign-in
 * throttle so a shared loopback tunnel or unconfigured proxy cannot lock out
 * every visitor together.
 */
export function createDeviceExchangeThrottle(options: DeviceExchangeThrottleOptions = {}): DeviceExchangeThrottle {
  const mode = options.mode ?? DEFAULT_LOGIN_THROTTLE_MODE;
  const maxRequests = Math.max(1, options.maxRequests ?? DEVICE_EXCHANGE_MAX_REQUESTS);
  const requestWindowMs = options.requestWindowMs ?? DEVICE_EXCHANGE_REQUEST_WINDOW_MS;
  const maxFailures = Math.max(1, options.maxFailures ?? DEVICE_EXCHANGE_MAX_FAILURES);
  const failureWindowMs = options.failureWindowMs ?? DEVICE_EXCHANGE_FAILURE_WINDOW_MS;
  const failureLockoutMs = options.failureLockoutMs ?? DEVICE_EXCHANGE_FAILURE_LOCKOUT_MS;
  const log = options.log ?? ((line: string) => logWarn(line));

  const requests = createAuthRateLimiter({
    maxAttempts: maxRequests,
    windowMs: requestWindowMs,
    lockoutMs: requestWindowMs,
    exemptLoopback: false,
  });
  const failures = createAuthRateLimiter({
    maxAttempts: maxFailures,
    windowMs: failureWindowMs,
    lockoutMs: failureLockoutMs,
    exemptLoopback: false,
  });
  const logged = new Map<string, number>();

  const noopAttempt: DeviceExchangeAttempt = {
    succeeded() {},
    failed() {},
    pending() {},
  };

  function noteLimit(
    logKey: string,
    client: LoginClient,
    enforced: boolean,
    reason: "failures" | "rate",
    retryAfterMs: number,
  ): void {
    const now = Date.now();
    if ((logged.get(logKey) ?? 0) > now) {
      return;
    }
    if (logged.size >= 1000) {
      for (const [entryKey, until] of logged) {
        if (until <= now) {
          logged.delete(entryKey);
        }
      }
    }
    logged.set(logKey, now + Math.max(1000, retryAfterMs));
    log(
      `player-one-auth: device-exchange ${enforced ? "rate limited" : "would rate limit"} ` +
        `via=${client.via} reason=${reason} (mode ${mode})`,
    );
  }

  return {
    mode,
    admit({ client }) {
      if (mode === "off") {
        return { kind: "allowed", attempt: noopAttempt };
      }
      const ipKey = normalizeRateLimitClientIp(client.address);
      const subject = { identity: ipKey };
      const enforced = mode === "enforce" && (client.via === "direct" || client.via === "trusted-proxy");

      const failureState = failures.check(subject);
      if (!failureState.allowed) {
        const retryAfterMs = failureState.retryAfterMs || failureLockoutMs;
        noteLimit(`failures:${ipKey}`, client, enforced, "failures", retryAfterMs);
        if (enforced) {
          return { kind: "throttled", retryAfterMs, reason: "failures" };
        }
      }

      const requestState = requests.check(subject);
      if (!requestState.allowed) {
        const retryAfterMs = requestState.retryAfterMs || requestWindowMs;
        noteLimit(`rate:${ipKey}`, client, enforced, "rate", retryAfterMs);
        if (enforced) {
          return { kind: "throttled", retryAfterMs, reason: "rate" };
        }
      }

      function recordRequest(): void {
        requests.recordFailure(subject);
        const afterRequest = requests.check(subject);
        if (!afterRequest.allowed) {
          noteLimit(`rate:${ipKey}`, client, enforced, "rate", afterRequest.retryAfterMs || requestWindowMs);
        }
      }

      return {
        kind: "allowed",
        attempt: {
          succeeded() {
            recordRequest();
            failures.reset(subject);
          },
          failed() {
            recordRequest();
            failures.recordFailure(subject);
            const afterFailure = failures.check(subject);
            if (!afterFailure.allowed) {
              noteLimit(
                `failures:${ipKey}`,
                client,
                enforced,
                "failures",
                afterFailure.retryAfterMs || failureLockoutMs,
              );
            }
          },
          pending() {},
        },
      };
    },
    dispose() {
      requests.dispose();
      failures.dispose();
      logged.clear();
    },
  };
}
