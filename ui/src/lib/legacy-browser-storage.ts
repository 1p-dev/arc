/**
 * Browser storage an older build wrote under the names it had before the
 * rename to Player One (operator ruling 45). The old names come from
 * runtime/src/canon/legacy-names.ts, which imports nothing, so the UI image
 * copies that one file (Dockerfile.ui).
 *
 * The drafts, the outbox and the upload checkpoints are moved here, once, before the first render
 * (main.tsx): the outbox is found by listing its prefix, and a listing that
 * ran first would miss what is still under the old one. Each value is copied
 * byte for byte, so an outbox entry keeps its idempotency id and a retry after
 * the move is still the same send. A value already under the new name wins,
 * because it is the newer of the two; the old one is deleted either way.
 *
 * The device token and the voice recordings move where they are read
 * (gateway/device-identity.ts, lib/voice-media-store.ts): the gateway may ask
 * for its token before this module runs, and IndexedDB is asynchronous.
 */
import { LEGACY_UI_STORAGE_KEY_PREFIXES } from "../../../runtime/src/canon/legacy-names.js";

/** Move every key under an old prefix to the new one, and delete the old key. Best effort. */
export function migrateLegacyBrowserStorage(storage?: Storage | null): void {
  let store: Storage | null | undefined = storage;
  try {
    store ??= typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return;
  }
  if (!store) return;

  let keys: string[];
  try {
    keys = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key !== null) keys.push(key);
    }
  } catch {
    return;
  }

  for (const key of keys) {
    const next = currentKeyFor(key);
    if (!next) continue;
    try {
      const value = store.getItem(key);
      if (value !== null && store.getItem(next) === null) store.setItem(next, value);
      store.removeItem(key);
    } catch {
      // Storage full or blocked: leave the old key for the next load to try again.
    }
  }
}

/** The key `key` is stored under now, or null when it is not under an old prefix. */
function currentKeyFor(key: string): string | null {
  for (const [legacy, current] of Object.entries(LEGACY_UI_STORAGE_KEY_PREFIXES)) {
    if (key.startsWith(legacy)) return `${current}${key.slice(legacy.length)}`;
  }
  return null;
}
