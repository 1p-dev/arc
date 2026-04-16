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
/**
 * Owner agents (main + any explicit owners) frequently collect secrets
 * at the start of multi-step setup flows (create sandbox agent -> write
 * ROLE.md / knowledge / workspace -> bind channel). The 2-min TTL for
 * sandboxed callers expired mid-flow in the 2026-04-16 live build. Bump
 * to 15 min when the caller is an owner-class agent. Sandboxed and other
 * callers keep the stricter 2-min default.
 */
const OWNER_TTL_MS = 15 * 60 * 1000;  // 15 minutes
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
 * Pick the right TTL for a secret based on the requesting agent. Owner
 * agents (main, agents designated via ownerAgent) get 15 min to cover
 * multi-step setup flows; sandboxed / other callers keep the 2-min
 * default.
 */
export function ttlForAgent(agentId: string | null | undefined): number {
  if (!agentId) return DEFAULT_TTL_MS;
  if (agentId === "main") return OWNER_TTL_MS;
  try {
    // Lazy require to avoid pulling agent-ownership into vault's public API.
    // Any agent recorded as an owner of another agent is trusted with the
    // longer TTL (they'll be setting up channel/tool bindings on the
    // agents they own).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getAllAgentOwners } = require("./agent-ownership.js");
    const owners: Record<string, string> = getAllAgentOwners();
    if (Object.values(owners).includes(agentId)) return OWNER_TTL_MS;
  } catch {
    // If the ownership module isn't loaded yet, treat as non-owner.
  }
  return DEFAULT_TTL_MS;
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
