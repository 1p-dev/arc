/**
 * Secrets a harness session's own processes are handed that no shape gives away (its adapter's loopback server
 * password, `acp.serverPasswordEnv`), held by Arc session while the session lives, so what the session writes into its
 * chat is masked of them (`agents/tool-result-mask/harness-secrets.ts`). Memory only; never logged or written.
 */

import { resolveGlobalMap } from "../../shared/global-singleton.js";

/** Maps value -> expiry epoch ms (`Infinity` while held without a TTL). */
const held = resolveGlobalMap<string, Map<string, number>>(Symbol.for("player-one.harness-session-secrets.v2"));

/** Cap on finite-TTL entries per session; permanent (no-TTL) secrets are never evicted. */
const MAX_FINITE_SECRETS_PER_SESSION = 128;

function pruneExpired(entries: Map<string, number>, now: number): void {
  for (const [value, expiresAt] of entries) {
    if (expiresAt <= now) {
      entries.delete(value);
    }
  }
}

function evictSoonestFiniteEntry(entries: Map<string, number>): boolean {
  let victimKey: string | undefined;
  let soonestExpiry = Number.POSITIVE_INFINITY;
  for (const [key, expiresAt] of entries) {
    if (!Number.isFinite(expiresAt)) {
      continue;
    }
    if (expiresAt < soonestExpiry) {
      soonestExpiry = expiresAt;
      victimKey = key;
    }
  }
  if (victimKey === undefined) {
    return false;
  }
  entries.delete(victimKey);
  return true;
}

function countFiniteEntries(entries: Map<string, number>): number {
  let count = 0;
  for (const expiresAt of entries.values()) {
    if (Number.isFinite(expiresAt)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Holds `value` as one of `sessionKey`'s secrets; the release forgets it again.
 * Optional `expiresAt` (epoch ms) lets short-lived per-turn secrets (such as
 * minted `run_notice` callback URLs) expire automatically without leaking memory.
 * Entries held without a TTL (`Infinity`, such as a harness adapter's loopback
 * server password) are never evicted when finite-TTL entries exceed the cap;
 * finite-TTL entries evict soonest-expiry first.
 */
export function holdHarnessSessionSecret(
  sessionKey: string,
  value: string | undefined,
  opts?: { expiresAt?: number; now?: number },
): () => void {
  if (!value) {
    return () => {};
  }
  const now = opts?.now ?? Date.now();
  const expiresAt =
    typeof opts?.expiresAt === "number" && Number.isFinite(opts.expiresAt) ? opts.expiresAt : Number.POSITIVE_INFINITY;
  if (expiresAt <= now) {
    return () => {};
  }
  const entries = held.get(sessionKey) ?? new Map<string, number>();
  pruneExpired(entries, now);
  const existing = entries.get(value);
  entries.set(value, existing !== undefined ? Math.max(existing, expiresAt) : expiresAt);
  if (Number.isFinite(expiresAt)) {
    let finiteCount = countFiniteEntries(entries);
    while (finiteCount > MAX_FINITE_SECRETS_PER_SESSION) {
      if (!evictSoonestFiniteEntry(entries)) {
        break;
      }
      finiteCount -= 1;
    }
  }
  held.set(sessionKey, entries);
  return () => {
    const current = held.get(sessionKey);
    current?.delete(value);
    if (current?.size === 0) {
      held.delete(sessionKey);
    }
  };
}

export function harnessSessionSecrets(sessionKey: string, now: number = Date.now()): string[] {
  const entries = held.get(sessionKey);
  if (!entries) {
    return [];
  }
  pruneExpired(entries, now);
  if (entries.size === 0) {
    held.delete(sessionKey);
    return [];
  }
  return [...entries.keys()];
}
