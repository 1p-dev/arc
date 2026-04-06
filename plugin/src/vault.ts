/**
 * In-memory secret vault with TTL expiration.
 *
 * Secrets are stored keyed by opaque tokens (`vault:UUID`). Each entry
 * expires after a configurable TTL (default 2 minutes). The vault is
 * never persisted to disk -- session death means all tokens die.
 *
 * Flow:
 *   1. UI POSTs the plaintext to `POST /__jobs__/vault/store`
 *   2. Vault returns an opaque token
 *   3. UI sends the token as the form answer (agent never sees plaintext)
 *   4. Downstream tools call `vaultResolve(token)` server-side
 */

import { randomUUID } from "crypto";

interface VaultEntry {
  value: string;
  expiresAt: number;
}

const store = new Map<string, VaultEntry>();

const DEFAULT_TTL_MS = 2 * 60 * 1000; // 2 minutes
const SWEEP_INTERVAL_MS = 30 * 1000;  // sweep every 30s

// Periodic sweep of expired entries
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of store) {
      if (now >= entry.expiresAt) {
        store.delete(token);
      }
    }
    // Stop the sweep timer when the store is empty
    if (store.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, SWEEP_INTERVAL_MS);
  // Don't let the sweep timer keep the process alive
  if (sweepTimer && typeof sweepTimer === "object" && "unref" in sweepTimer) {
    sweepTimer.unref();
  }
}

/**
 * Store a secret and return an opaque token.
 * @param value  The plaintext secret.
 * @param ttlMs  Time-to-live in milliseconds. Default 2 minutes.
 * @returns      Token string in the form `vault:UUID`.
 */
export function vaultStore(value: string, ttlMs: number = DEFAULT_TTL_MS): string {
  const id = randomUUID();
  const token = `vault:${id}`;
  store.set(token, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
  ensureSweep();
  return token;
}

/**
 * Resolve a vault token to its plaintext value.
 * Returns `null` if the token doesn't exist or has expired.
 * Does NOT consume (delete) the token -- it may be resolved
 * multiple times within its TTL.
 */
export function vaultResolve(token: string): string | null {
  const entry = store.get(token);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    store.delete(token);
    return null;
  }
  return entry.value;
}

/**
 * Resolve and immediately delete a vault token (one-time use).
 * Returns `null` if the token doesn't exist or has expired.
 */
export function vaultConsumeOnce(token: string): string | null {
  const entry = store.get(token);
  if (!entry) return null;
  store.delete(token);
  if (Date.now() >= entry.expiresAt) {
    return null;
  }
  return entry.value;
}

/** Number of active (non-expired) entries. Mostly for testing. */
export function vaultSize(): number {
  const now = Date.now();
  let count = 0;
  for (const entry of store.values()) {
    if (now < entry.expiresAt) count++;
  }
  return count;
}

/** Clear all entries. Mostly for testing. */
export function vaultClear(): void {
  store.clear();
}
