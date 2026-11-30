/**
 * Secrets a harness session's own processes are handed that no shape gives away (its adapter's loopback server
 * password, `acp.serverPasswordEnv`), held by Arc session while the session lives, so what the session writes into its
 * chat is masked of them (`agents/tool-result-mask/harness-secrets.ts`). Memory only; never logged or written.
 */

import { resolveGlobalMap } from "../../shared/global-singleton.js";

/** Maps value -> expiry epoch ms (`Infinity` while held without a TTL). */
const held = resolveGlobalMap<string, Map<string, number>>(Symbol.for("player-one.harness-session-secrets.v2"));

const MAX_SECRETS_PER_SESSION = 128;

function pruneExpired(entries: Map<string, number>, now: number): void {
  for (const [value, expiresAt] of entries) {
    if (expiresAt <= now) {
      entries.delete(value);
    }
  }
}

/**
 * Holds `value` as one of `sessionKey`'s secrets; the release forgets it again.
 * Optional `expiresAt` (epoch ms) lets short-lived per-turn secrets (such as
 * minted `run_notice` callback URLs) expire automatically without leaking memory.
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
  while (entries.size > MAX_SECRETS_PER_SESSION) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    entries.delete(oldest);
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
