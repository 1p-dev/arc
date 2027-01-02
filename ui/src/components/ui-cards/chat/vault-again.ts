/**
 * The vault field binding names a refused answer or failed capture carried, kept by card, round and revision until the
 * answer is accepted or the card moves on. Only field names are ever stored here — never typed values, never vault
 * tickets — so a card that moves between the chat, a tab or a window (or whose tab closes while the answer is in
 * flight) still requires those fields again instead of silently submitting an optional secret empty.
 *
 * Stored in this tab's `sessionStorage` (with an in-memory fallback when storage is blocked) so same-tab moves share it
 * live through `useSyncExternalStore` and a new window opened without `noopener` starts with a copy. This file stays in
 * `ui-cards/chat/` so the chat page's eager graph never pulls the card chunk.
 */

import { KEPT_PREFIX, onForgetAllTyping, onTypingTaken, typingChanged } from "./kept-typing";

export const VAULT_AGAIN_PREFIX = KEPT_PREFIX.vaultAgain;

export type VaultAgainEntry = {
  round: number;
  revision: number;
  names: readonly string[];
};

const NONE: readonly string[] = [];
const memoryFallback = new Map<string, string>();
const parsedCache = new Map<string, { raw: string; revision: number; names: readonly string[] }>();
const listeners = new Map<string, Set<() => void>>();

const keyOf = (uiId: string, round: number) => `${VAULT_AGAIN_PREFIX}${uiId}:${round}`;

function storageOrNull(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function cleanNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (typeof name === "string" && name.length > 0 && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function parseEntry(raw: string): { revision: number; names: readonly string[] } | null {
  try {
    const parsed = JSON.parse(raw) as { revision?: unknown; names?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.revision) || !Array.isArray(parsed.names)) return null;
    const names = cleanNames(parsed.names as string[]);
    return names.length > 0 ? { revision: parsed.revision as number, names } : null;
  } catch {
    return null;
  }
}

function readRaw(key: string): string | null {
  const storage = storageOrNull();
  if (storage) {
    try {
      const stored = storage.getItem(key);
      if (stored !== null) return stored;
    } catch {
      // Fall through to in-memory fallback below.
    }
  }
  return memoryFallback.get(key) ?? null;
}

function notify(uiId: string): void {
  for (const listener of [...(listeners.get(uiId) ?? [])]) listener();
}

function clearCardCache(uiId: string): void {
  const prefix = `${VAULT_AGAIN_PREFIX}${uiId}:`;
  for (const key of [...parsedCache.keys()]) if (key.startsWith(prefix)) parsedCache.delete(key);
}

/** Subscribes a card mount to changes in its refused secret field names on this page. */
export function subscribeVaultAgain(uiId: string, listener: () => void): () => void {
  const own = listeners.get(uiId) ?? new Set();
  listeners.set(uiId, own);
  own.add(listener);
  return () => {
    own.delete(listener);
    if (own.size === 0 && listeners.get(uiId) === own) listeners.delete(uiId);
  };
}

/**
 * The refused secret field names for this card at `(round, revision)`, or an empty list. Returns a referentially stable
 * array while the stored entry is unchanged, as `useSyncExternalStore` requires.
 */
export function readVaultAgain(uiId: string, round: number, revision: number): readonly string[] {
  const key = keyOf(uiId, round);
  const raw = readRaw(key);
  if (!raw) return NONE;
  const cached = parsedCache.get(key);
  if (cached && cached.raw === raw) return cached.revision === revision ? cached.names : NONE;
  const parsed = parseEntry(raw);
  if (!parsed) return NONE;
  parsedCache.set(key, { raw, revision: parsed.revision, names: parsed.names });
  return parsed.revision === revision ? parsed.names : NONE;
}

/** The card's stored refused secret field names with their round and revision, if any. */
export function readStoredVaultAgain(uiId: string): VaultAgainEntry | null {
  const prefix = `${VAULT_AGAIN_PREFIX}${uiId}:`;
  const found = new Map<number, string>();
  for (const [key, raw] of memoryFallback) {
    if (!key.startsWith(prefix)) continue;
    const tail = key.slice(prefix.length);
    if (/^\d+$/.test(tail)) found.set(Number(tail), raw);
  }
  const storage = storageOrNull();
  if (storage) {
    try {
      for (const key of Object.keys(storage)) {
        if (!key.startsWith(prefix)) continue;
        const tail = key.slice(prefix.length);
        const raw = /^\d+$/.test(tail) ? storage.getItem(key) : null;
        if (raw !== null) found.set(Number(tail), raw);
      }
    } catch {
      // Ignore blocked storage; memoryFallback entries above still apply.
    }
  }
  let best: VaultAgainEntry | null = null;
  for (const [round, raw] of found) {
    const parsed = parseEntry(raw);
    if (!parsed) continue;
    if (!best || compareVersion(round, parsed.revision, best.round, best.revision) > 0) best = { round, revision: parsed.revision, names: parsed.names };
  }
  return best;
}

/** Compares `(aRound, aRevision)` to `(bRound, bRevision)`: `< 0` when older, `0` when equal, `> 0` when newer. */
function compareVersion(aRound: number, aRevision: number, bRound: number, bRevision: number): number {
  return aRound !== bRound ? aRound - bRound : aRevision - bRevision;
}

function parseKeyRound(prefix: string, key: string): number | null {
  if (!key.startsWith(prefix)) return null;
  const tail = key.slice(prefix.length);
  return /^\d+$/.test(tail) ? Number(tail) : null;
}

/**
 * Records refused secret field names for this card at `(round, revision)`, ignoring writes older than what is already
 * stored and dropping only strictly older rounds for the same card.
 */
export function rememberVaultAgain(uiId: string, round: number, revision: number, names: readonly string[]): void {
  const incoming = cleanNames(names);
  if (incoming.length === 0) return;
  const stored = readStoredVaultAgain(uiId);
  if (stored && compareVersion(round, revision, stored.round, stored.revision) < 0) return;
  const existing = readVaultAgain(uiId, round, revision);
  const merged = cleanNames([...existing, ...incoming]);
  const key = keyOf(uiId, round);
  const serialized = JSON.stringify({ revision, names: merged });
  const prefix = `${VAULT_AGAIN_PREFIX}${uiId}:`;
  const isStrictlyOlder = (k: string, raw: string | null) => {
    const entryRound = parseKeyRound(prefix, k);
    const parsed = entryRound !== null && raw ? parseEntry(raw) : null;
    return entryRound === null || !parsed || compareVersion(entryRound, parsed.revision, round, revision) < 0;
  };

  let removedOther = false;
  for (const k of [...memoryFallback.keys()]) {
    if (k.startsWith(prefix) && k !== key && isStrictlyOlder(k, memoryFallback.get(k) ?? null)) {
      memoryFallback.delete(k);
      parsedCache.delete(k);
      removedOther = true;
    }
  }
  const storage = storageOrNull();
  if (storage) {
    try {
      for (const k of Object.keys(storage)) {
        if (k.startsWith(prefix) && k !== key && isStrictlyOlder(k, storage.getItem(k))) {
          storage.removeItem(k);
          parsedCache.delete(k);
          removedOther = true;
        }
      }
    } catch {
      // Blocked storage falls through below.
    }
  }

  if (!removedOther && readRaw(key) === serialized) return;

  if (storage) {
    try {
      storage.setItem(key, serialized);
      memoryFallback.delete(key);
    } catch {
      memoryFallback.set(key, serialized);
    }
  } else {
    memoryFallback.set(key, serialized);
  }
  parsedCache.set(key, { raw: serialized, revision, names: merged });
  notify(uiId);
  typingChanged(uiId);
}

/**
 * Forgets refused secret field names for the card. With `keep`, drops only entries strictly older than
 * `(keep.round, keep.revision)` (or at-or-older when `keep.settled` is true), so a stale cached record never wipes a
 * newer refusal from another window.
 */
export function dropVaultAgain(uiId: string, keep?: { round: number; revision: number; settled?: boolean }): void {
  const prefix = `${VAULT_AGAIN_PREFIX}${uiId}:`;
  const shouldKeep = (key: string, raw: string | null) => {
    if (!keep || !raw) return false;
    const entryRound = parseKeyRound(prefix, key);
    const parsed = entryRound === null ? null : parseEntry(raw);
    if (entryRound === null || !parsed) return false;
    const cmp = compareVersion(entryRound, parsed.revision, keep.round, keep.revision);
    return keep.settled ? cmp > 0 : cmp >= 0;
  };

  let changed = false;
  for (const key of [...memoryFallback.keys()]) {
    if (!key.startsWith(prefix) || shouldKeep(key, memoryFallback.get(key) ?? null)) continue;
    memoryFallback.delete(key);
    parsedCache.delete(key);
    changed = true;
  }
  const storage = storageOrNull();
  if (storage) {
    try {
      for (const key of Object.keys(storage)) {
        if (!key.startsWith(prefix) || shouldKeep(key, storage.getItem(key))) continue;
        storage.removeItem(key);
        parsedCache.delete(key);
        changed = true;
      }
    } catch {
      // Blocked: nothing was written there either.
    }
  }
  if (changed) {
    notify(uiId);
    typingChanged(uiId);
  }
}

/** Clears this card's in-memory cache after another page replaces its sessionStorage entries, and wakes subscribers. */
export function notifyVaultAgain(uiId: string): void {
  const prefix = `${VAULT_AGAIN_PREFIX}${uiId}:`;
  for (const key of [...memoryFallback.keys()]) if (key.startsWith(prefix)) memoryFallback.delete(key);
  clearCardCache(uiId);
  notify(uiId);
}

/** Clears all in-memory entries (called on sign-out alongside sessionStorage cleanup) and wakes every mounted card. */
export function clearVaultAgainMemory(): void {
  memoryFallback.clear();
  parsedCache.clear();
  for (const uiId of [...listeners.keys()]) notify(uiId);
}

onForgetAllTyping(() => clearVaultAgainMemory());
onTypingTaken((uiId) => notifyVaultAgain(uiId));
