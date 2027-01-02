/**
 * Short in-memory connection-level health backoff for router connections (e.g. `cliproxy:default`).
 *
 * When the router process itself is down (transport failure) or rejecting the shared client key
 * (`401 invalid_credential` / `no_credentials`), Arc skips remaining sibling `cliproxy:a*` profiles
 * immediately and fails over to direct accounts without writing individual cooldowns onto healthy
 * `cliproxy:a1..a8` profiles in `auth-profiles.json`.
 *
 * Per-account 502/503/504 responses from CLIProxyAPI (including `auth_unavailable`, `auth_not_found`,
 * and `model_cooldown`) are NOT router-down outages: they rotate to the next account (honouring
 * `Retry-After` on the hitting account alone when present).
 *
 * When a harness list has ONLY router accounts (or every direct fallback is cooling/disabled), one
 * probe per backoff window is allowed so recovery is detected promptly.
 */

import type { Refusal } from "./limit-signal.js";

export const ROUTER_CONNECTION_BACKOFF_MS = 20_000;

type BackoffEntry = {
  unreachableUntil: number;
  probeClaimed: boolean;
};

const backoffByConnection = new Map<string, BackoffEntry>();

function normalizeKey(from: string): string {
  return from.trim();
}

/** Records that router connection `from` is unreachable for `ttlMs` (default 20 s). */
export function markRouterConnectionUnreachable(
  from: string,
  now: number = Date.now(),
  ttlMs: number = ROUTER_CONNECTION_BACKOFF_MS,
): void {
  const key = normalizeKey(from);
  if (!key) {
    return;
  }
  backoffByConnection.set(key, {
    unreachableUntil: now + Math.max(0, ttlMs),
    probeClaimed: false,
  });
}

/** Clears any active backoff for router connection `from` immediately on a successful call. */
export function markRouterConnectionHealthy(from: string): void {
  const key = normalizeKey(from);
  if (!key) {
    return;
  }
  backoffByConnection.delete(key);
}

/** True while router connection `from` is inside its active unreachable backoff window. */
export function isRouterConnectionUnreachable(from: string, now: number = Date.now()): boolean {
  const key = normalizeKey(from);
  if (!key) {
    return false;
  }
  const entry = backoffByConnection.get(key);
  if (!entry) {
    return false;
  }
  if (now >= entry.unreachableUntil) {
    backoffByConnection.delete(key);
    return false;
  }
  return true;
}

/**
 * Claims the single recovery probe allowed during an active backoff window for a router-only pool.
 * Returns true at most once per backoff window while unreachable; returns false if already claimed
 * or if the connection is not currently backed off.
 */
export function claimRouterConnectionProbe(from: string, now: number = Date.now()): boolean {
  const key = normalizeKey(from);
  if (!key) {
    return false;
  }
  const entry = backoffByConnection.get(key);
  if (!entry || now >= entry.unreachableUntil) {
    if (entry) {
      backoffByConnection.delete(key);
    }
    return false;
  }
  if (entry.probeClaimed) {
    return false;
  }
  entry.probeClaimed = true;
  return true;
}

/** Synthetic retryable 503 refusal representing an unreachable router connection (never quotes URLs or secrets). */
export function routerUnreachableRefusal(): Refusal {
  return {
    status: 503,
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({
      error: {
        type: "router_unreachable",
        message: "CLIProxyAPI router is unreachable right now.",
      },
    }),
    routerUnreachable: true,
  };
}

function isSharedRouterAuthFailure(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return false;
    }
    const err = (parsed as { error?: unknown }).error;
    if (typeof err === "string") {
      const lower = err.trim().toLowerCase();
      return lower === "invalid api key" || lower === "missing api key";
    }
    if (err && typeof err === "object") {
      const type = (err as { type?: unknown }).type;
      return type === "invalid_credential" || type === "no_credentials";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * True ONLY when a refusal on a router-derived attempt proves a shared router connection failure:
 * a pre-response transport error (`routerUnreachable: true`), or the router's own shared client-key
 * `401` (`invalid_credential` / `no_credentials`).
 *
 * HTTP 502/503/504 responses (including CLIProxyAPI's per-auth `503 auth_unavailable`,
 * `auth_not_found`, and `model_cooldown`) are NOT shared router failures.
 */
export function isSharedRouterConnectionRefusal(refusal: Refusal): boolean {
  if (refusal.routerUnreachable === true) {
    return true;
  }
  return refusal.status === 401 && isSharedRouterAuthFailure(refusal.body);
}

const ROUTER_TRANSPORT_ERROR_RE =
  /\b(?:econnrefused|econnreset|etimedout|enotfound|ehostunreach|econnaborted|epipe|fetch failed|socket hang up|connection refused|invalid_credential|no_credentials)\b/i;

/** True when a translated stream error message indicates the router connection itself is unreachable or rejected the shared key. */
export function isRouterTransportErrorMessage(message: string | undefined): boolean {
  return typeof message === "string" && ROUTER_TRANSPORT_ERROR_RE.test(message);
}

/** Clears all router connection backoff state (tests only). */
export function clearRouterConnectionHealthForTests(): void {
  backoffByConnection.clear();
}
