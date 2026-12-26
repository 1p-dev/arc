import { useCallback, useSyncExternalStore } from "react";

/**
 * What the page knows about changes to one chat's own account pool. Two reads name the pool a chat pays from
 * (`routing.test` and, on a coding harness, `harnesses.pool.effective`), and each keeps its last answer when a read
 * fails. After a change such an answer names the old payer, so:
 *
 * - a pool written from this page counts (`noteChatPoolWritten`), and an answer asked for before the count moved no
 *   longer names the chat's pool;
 * - a change made elsewhere (another tab, an agent, a reset) is only told (`noteChatPoolMayHaveChanged`): the row may
 *   have changed in something else, so its readers ask again and keep their answer until then.
 */
const writes = new Map<string, number>();
const changes = new Map<string, number>();
const writeListeners = new Set<() => void>();
const changeListeners = new Map<string, Set<() => void>>();

/** How many writes of the chat's pool have settled in this page. */
export function chatPoolWrites(sessionKey: string | null | undefined): number {
  return sessionKey ? (writes.get(sessionKey) ?? 0) : 0;
}

/** A write of the chat's pool was stored, or may have been: its answer never came. */
export function noteChatPoolWritten(sessionKey: string): void {
  writes.set(sessionKey, chatPoolWrites(sessionKey) + 1);
  for (const listener of [...writeListeners]) listener();
}

/** `chatPoolWrites`, drawn again when it moves. */
export function useChatPoolWrites(sessionKey: string | null | undefined): number {
  const subscribe = useCallback((listener: () => void) => {
    writeListeners.add(listener);
    return () => writeListeners.delete(listener);
  }, []);
  return useSyncExternalStore(subscribe, () => chatPoolWrites(sessionKey));
}

/** How often the chat's row was said to have changed: a failed read after that leaves an answer that may be old. */
export function chatPoolChanges(sessionKey: string | null | undefined): number {
  return sessionKey ? (changes.get(sessionKey) ?? 0) : 0;
}

/** The chat's row changed somewhere, its pool perhaps with it. */
export function noteChatPoolMayHaveChanged(sessionKey: string): void {
  changes.set(sessionKey, chatPoolChanges(sessionKey) + 1);
  for (const listener of [...(changeListeners.get(sessionKey) ?? [])]) listener();
}

/** Run `listener` whenever the chat's pool may have changed elsewhere. Returns the unsubscribe. */
export function subscribeChatPoolChanges(sessionKey: string, listener: () => void): () => void {
  const listeners = changeListeners.get(sessionKey) ?? new Set();
  changeListeners.set(sessionKey, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && changeListeners.get(sessionKey) === listeners) changeListeners.delete(sessionKey);
  };
}
