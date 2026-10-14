/**
 * Temporary in-memory secret transport with TTL expiration.
 *
 * Secrets are stored keyed by opaque tokens (`vault:UUID`). Each entry
 * expires after a configurable TTL. The vault is never persisted to
 * disk -- a runtime restart wipes every token regardless of TTL. For
 * credentials that need to survive restarts, callers should use the
 * `persist: { name }` flow on `user_prompt secret`; it writes to the encrypted
 * durable vault and returns a native reference. Plaintext resolution remains
 * an internal trusted-component operation and is never registered as an agent tool.
 *
 * Flow:
 *   1. UI POSTs the plaintext to `POST /__jobs__/vault/store`
 *   2. Vault returns an opaque token
 *   3. UI sends the token as the form answer (the agent never sees plaintext)
 *   4. A trusted setup component calls `vaultResolve(token)` server-side
 *
 * The store and its sweep timer are held on one process-wide slot: the HTTP
 * handler that stores a token and the component that resolves it can sit in
 * different module graphs while the plugin loader still evaluates this module
 * a second time, and two maps would make every token "unknown" in the graph
 * that did not mint it. Proven by `secret-transport.plugin-graph-singleton.test.ts`.
 */

import { randomUUID } from "crypto";
import { getAllAgentOwners } from "../agents/sandbox/ownership.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

interface VaultEntry {
  value: string;
  expiresAt: number;
}

type SecretTransportState = {
  store: Map<string, VaultEntry>;
  sweepTimer: ReturnType<typeof setInterval> | null;
};

const SECRET_TRANSPORT_STATE_KEY: unique symbol = Symbol.for(
  "player-one.vault.secret-transport",
) as unknown as typeof SECRET_TRANSPORT_STATE_KEY;

const state = resolveGlobalSingleton<SecretTransportState>(SECRET_TRANSPORT_STATE_KEY, () => ({
  store: new Map<string, VaultEntry>(),
  sweepTimer: null,
}));

const store = state.store;

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour (non-owner / sandbox)
/**
 * Owner agents (main + any explicit owners) collect secrets at the start
 * of multi-step setup flows (create sandbox agent -> write ROLE.md /
 * knowledge / workspace -> bind channel) and also pass them down to
 * coordinator/worker subagents that may not run until much later. The
 * original 15-min owner TTL expired mid-flow during a long Apollo.io
 * orchestrator run on 2026-05-13 (the in-memory map was actually wiped
 * by a runtime restart, but the short window made it worse). Bumped to
 * 24h so the working-session lifetime, not the TTL, is what governs
 * expiry. Non-owner / sandbox callers keep the shorter 1h default as a
 * defence-in-depth boundary.
 */
const OWNER_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SWEEP_INTERVAL_MS = 30 * 1000; // sweep every 30s

// Periodic sweep of expired entries

function ensureSweep() {
  if (state.sweepTimer) {
    return;
  }
  // Through the periodic seam. The body is synchronous, so what it charges to
  // `timer:vault-secret-sweep` is the whole tick -- and this timer's period is
  // 30s, which is the cadence 0.3.213 blocked on.
  state.sweepTimer = startPeriodicTask({
    name: "vault-secret-sweep",
    intervalMs: SWEEP_INTERVAL_MS,
    run: () => {
      const now = Date.now();
      for (const [token, entry] of store) {
        if (now >= entry.expiresAt) {
          store.delete(token);
        }
      }
      // Stop the sweep timer when the store is empty
      if (store.size === 0 && state.sweepTimer) {
        clearInterval(state.sweepTimer);
        state.sweepTimer = null;
      }
    },
  });
  // Don't let the sweep timer keep the process alive
  if (state.sweepTimer && typeof state.sweepTimer === "object" && "unref" in state.sweepTimer) {
    state.sweepTimer.unref();
  }
}

/**
 * Store a secret and return an opaque token.
 * @param value  The plaintext secret.
 * @param ttlMs  Time-to-live in milliseconds. Default 1 hour.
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
 * agents (main, agents designated via ownerAgent) get 24h to cover the
 * working-session lifetime; sandboxed / other callers keep the 1h
 * default.
 */
export function ttlForAgent(agentId: string | null | undefined): number {
  if (!agentId) {
    return DEFAULT_TTL_MS;
  }
  if (agentId === "main") {
    return OWNER_TTL_MS;
  }
  try {
    // Any agent recorded as an owner of another agent is trusted with the
    // longer TTL (they'll be setting up channel/tool bindings on the agents
    // they own). The catch is the fail-open path: an owner map that cannot
    // be read means non-owner.
    const owners: Record<string, string> = getAllAgentOwners();
    if (Object.values(owners).includes(agentId)) {
      return OWNER_TTL_MS;
    }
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
  if (!entry) {
    return null;
  }
  if (Date.now() >= entry.expiresAt) {
    store.delete(token);
    return null;
  }
  return entry.value;
}

/** Explicitly invalidate a token without resolving or returning its value. */
export function vaultInvalidate(token: string): boolean {
  const removed = store.delete(token);
  if (store.size === 0 && state.sweepTimer) {
    clearInterval(state.sweepTimer);
    state.sweepTimer = null;
  }
  return removed;
}

/**
 * Resolve and immediately delete a vault token (one-time use).
 * Returns `null` if the token doesn't exist or has expired.
 */
export function vaultConsumeOnce(token: string): string | null {
  const entry = store.get(token);
  if (!entry) {
    return null;
  }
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
    if (now < entry.expiresAt) {
      count++;
    }
  }
  return count;
}

/** Clear all entries. Mostly for testing. */
export function vaultClear(): void {
  store.clear();
}
