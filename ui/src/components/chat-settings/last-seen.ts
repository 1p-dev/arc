/**
 * The last answer a page of the Chat settings modal read for each chat, so a page opened again (another page and
 * back, or the modal closed and opened) shows it at once and reads afresh behind it, rather than starting from a
 * loader (Frank, 2026-11-13: "get rid of the ugly 'loading pinned items' that flickers when i change tab"). Pages
 * share no state, so this is the one thing they keep: a few chats' worth per kind, the oldest dropped, gone with the
 * tab.
 */
const LIMIT = 20;
const every = new Set<Map<string, unknown>>();

export function lastSeen<T>() {
  const held = new Map<string, T>();
  every.add(held as Map<string, unknown>);
  return {
    get: (sessionKey: string): T | undefined => held.get(sessionKey),
    set: (sessionKey: string, value: T): void => {
      held.delete(sessionKey);
      held.set(sessionKey, value);
      if (held.size > LIMIT) held.delete(held.keys().next().value as string);
    },
  };
}

/** Forgets everything held, for tests, which each start from a first read. */
export function forgetLastSeen(): void {
  for (const held of every) held.clear();
}
