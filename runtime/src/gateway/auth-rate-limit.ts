/**
 * In-memory sliding-window rate limiter for runtime authentication attempts.
 *
 * Tracks failed auth attempts by {scope, subject}. A scope lets callers keep
 * independent counters for different credential classes (for example, shared
 * runtime token/password vs device-token auth) while still sharing one
 * limiter instance.
 *
 * A SUBJECT IS AN ADDRESS OR AN IDENTITY, AND THE TWO ARE DIFFERENT KINDS OF
 * FACT. Everything here began as "which IP is this", so every key was resolved
 * AS an address and anything that was not one collapsed to the literal string
 * `"unknown"` -- one bucket for every caller the resolver could not read. That
 * is fine while every caller is an address and silently wrong the moment one is
 * not: A2A's protocol route counts an AUTHENTICATED peer's refusals under its
 * peer id, and every peer on the instance shared one bucket, so one peer's
 * failures locked out every other and one peer's success cleared them all
 * (found by the independent re-review of section 02 chunk B, R1). So a caller
 * may now hand this limiter `{ identity }` instead of an address; an identity
 * is used verbatim, is never resolved as an address, and is never loopback
 * exempt, because loopback is a property of addresses.
 *
 * Design decisions:
 * - Pure in-memory Map – no external dependencies; suitable for a single
 *   runtime process.  The Map is periodically pruned to avoid unbounded
 *   growth.
 * - Loopback addresses (127.0.0.1 / ::1) are exempt by default so that local
 *   CLI sessions are never locked out.
 * - The module is side-effect-free: callers create an instance via
 *   {@link createAuthRateLimiter} and pass it where needed.
 */

import { isLoopbackAddress, resolveClientIp } from "./net.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RateLimitConfig {
  /** Maximum failed attempts before blocking.  @default 10 */
  maxAttempts?: number;
  /** Sliding window duration in milliseconds.     @default 60_000 (1 min) */
  windowMs?: number;
  /** Lockout duration in milliseconds after the limit is exceeded.  @default 300_000 (5 min) */
  lockoutMs?: number;
  /** Exempt loopback (localhost) addresses from rate limiting.  @default true */
  exemptLoopback?: boolean;
  /** Background prune interval in milliseconds; set <= 0 to disable auto-prune.  @default 60_000 */
  pruneIntervalMs?: number;
}

/**
 * Who a counter is kept for.
 *
 * A bare string (or `undefined`) is an ADDRESS and is canonicalized through
 * `normalizeRateLimitClientIp`, which is what every caller here has always
 * passed. `{ identity }` is a caller this instance has authenticated and can
 * name -- a peer id, not an address -- and it is taken as it stands.
 *
 * Deliberately a shape rather than a prefix convention on the string: a prefix
 * is a rule a caller has to remember and a reader has to recognise, and the
 * defect this replaced was exactly a string that looked like a key and was
 * resolved as an address.
 */
export type RateLimitSubject = string | undefined | { identity: string };

/** Keeps an identity's bucket from ever colliding with an address's. */
const IDENTITY_KEY_PREFIX = "id:";

export const AUTH_RATE_LIMIT_SCOPE_DEFAULT = "default";
export const AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET = "shared-secret";
export const AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN = "device-token";
/** Instance tokens a device signed in to the platform presents (`gateway/platform-token.ts`). */
export const AUTH_RATE_LIMIT_SCOPE_PLATFORM_TOKEN = "platform-token"; // secret-scan-ok: a scope name
export const AUTH_RATE_LIMIT_SCOPE_HOOK_AUTH = "hook-auth";
export const AUTH_RATE_LIMIT_SCOPE_API_KEY = "api-key";

export interface RateLimitEntry {
  /** Timestamps (epoch ms) of recent failed attempts inside the window. */
  attempts: number[];
  /** If set, requests from this IP are blocked until this epoch-ms instant. */
  lockedUntil?: number;
}

export interface RateLimitCheckResult {
  /** Whether the request is allowed to proceed. */
  allowed: boolean;
  /** Number of remaining attempts before the limit is reached. */
  remaining: number;
  /** Milliseconds until the lockout expires (0 when not locked). */
  retryAfterMs: number;
}

export interface AuthRateLimiter {
  /** Check whether `subject` is currently allowed to attempt authentication. */
  check(subject: RateLimitSubject, scope?: string): RateLimitCheckResult;
  /** Record a failed authentication attempt for `subject`. */
  recordFailure(subject: RateLimitSubject, scope?: string): void;
  /** Reset the rate-limit state for `subject` (e.g. after a successful login). */
  reset(subject: RateLimitSubject, scope?: string): void;
  /** Return the current number of tracked subjects (useful for diagnostics). */
  size(): number;
  /** Remove expired entries and release memory. */
  prune(): void;
  /** Dispose the limiter and cancel periodic cleanup timers. */
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_WINDOW_MS = 60_000; // 1 minute
const DEFAULT_LOCKOUT_MS = 300_000; // 5 minutes
const PRUNE_INTERVAL_MS = 60_000; // prune stale entries every minute

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Canonicalize client IPs used for auth throttling so all call sites
 * share one representation (including IPv4-mapped IPv6 forms).
 */
export function normalizeRateLimitClientIp(ip: string | undefined): string {
  return resolveClientIp({ remoteAddr: ip }) ?? "unknown";
}

export function createAuthRateLimiter(config?: RateLimitConfig): AuthRateLimiter {
  const maxAttempts = config?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const windowMs = config?.windowMs ?? DEFAULT_WINDOW_MS;
  const lockoutMs = config?.lockoutMs ?? DEFAULT_LOCKOUT_MS;
  const exemptLoopback = config?.exemptLoopback ?? true;
  const pruneIntervalMs = config?.pruneIntervalMs ?? PRUNE_INTERVAL_MS;

  const entries = new Map<string, RateLimitEntry>();

  // Periodic cleanup to avoid unbounded map growth.
  const pruneTimer = pruneIntervalMs > 0 ? setInterval(() => prune(), pruneIntervalMs) : null;
  // Allow the Node.js process to exit even if the timer is still active.
  if (pruneTimer?.unref) {
    pruneTimer.unref();
  }

  function normalizeScope(scope: string | undefined): string {
    return (scope ?? AUTH_RATE_LIMIT_SCOPE_DEFAULT).trim() || AUTH_RATE_LIMIT_SCOPE_DEFAULT;
  }

  function normalizeIp(ip: string | undefined): string {
    return normalizeRateLimitClientIp(ip);
  }

  function resolveKey(
    subject: RateLimitSubject,
    rawScope: string | undefined,
  ): {
    key: string;
    exempt: boolean;
  } {
    const scope = normalizeScope(rawScope);
    if (typeof subject === "object") {
      // An identity is not resolved, not normalized and not exempt: it is this
      // instance's own name for a caller it authenticated, and loopback is a
      // property of addresses.
      return { key: `${scope}:${IDENTITY_KEY_PREFIX}${subject.identity}`, exempt: false };
    }
    const ip = normalizeIp(subject);
    return { key: `${scope}:${ip}`, exempt: exemptLoopback && isLoopbackAddress(ip) };
  }

  function slideWindow(entry: RateLimitEntry, now: number): void {
    const cutoff = now - windowMs;
    // Remove attempts that fell outside the window.
    entry.attempts = entry.attempts.filter((ts) => ts > cutoff);
  }

  function check(subject: RateLimitSubject, rawScope?: string): RateLimitCheckResult {
    const { key, exempt } = resolveKey(subject, rawScope);
    if (exempt) {
      return { allowed: true, remaining: maxAttempts, retryAfterMs: 0 };
    }

    const now = Date.now();
    const entry = entries.get(key);

    if (!entry) {
      return { allowed: true, remaining: maxAttempts, retryAfterMs: 0 };
    }

    // Still locked out?
    if (entry.lockedUntil && now < entry.lockedUntil) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: entry.lockedUntil - now,
      };
    }

    // Lockout expired – clear it.
    if (entry.lockedUntil && now >= entry.lockedUntil) {
      entry.lockedUntil = undefined;
      entry.attempts = [];
    }

    slideWindow(entry, now);
    const remaining = Math.max(0, maxAttempts - entry.attempts.length);
    return { allowed: remaining > 0, remaining, retryAfterMs: 0 };
  }

  function recordFailure(subject: RateLimitSubject, rawScope?: string): void {
    const { key, exempt } = resolveKey(subject, rawScope);
    if (exempt) {
      return;
    }

    const now = Date.now();
    let entry = entries.get(key);

    if (!entry) {
      entry = { attempts: [] };
      entries.set(key, entry);
    }

    // If currently locked, do nothing (already blocked).
    if (entry.lockedUntil && now < entry.lockedUntil) {
      return;
    }

    slideWindow(entry, now);
    entry.attempts.push(now);

    if (entry.attempts.length >= maxAttempts) {
      entry.lockedUntil = now + lockoutMs;
    }
  }

  function reset(subject: RateLimitSubject, rawScope?: string): void {
    const { key } = resolveKey(subject, rawScope);
    entries.delete(key);
  }

  function prune(): void {
    const now = Date.now();
    for (const [key, entry] of entries) {
      // If locked out, keep the entry until the lockout expires.
      if (entry.lockedUntil && now < entry.lockedUntil) {
        continue;
      }
      slideWindow(entry, now);
      if (entry.attempts.length === 0) {
        entries.delete(key);
      }
    }
  }

  function size(): number {
    return entries.size;
  }

  function dispose(): void {
    if (pruneTimer) {
      clearInterval(pruneTimer);
    }
    entries.clear();
  }

  return { check, recordFailure, reset, size, prune, dispose };
}
