/**
 * One handler per live attempt, by session key: how code outside a run (a
 * tool, the gateway) reaches the attempt of that session that is running now.
 * The mid-turn model switch, the agent's own compaction and the yield trigger
 * all reach their attempt this way.
 *
 * The map sits on `globalThis` under a fixed slot: a bundle split must not
 * leave the caller and the attempt holding two different maps, and a reader
 * outside this module (the yield trigger's) finds it by that name.
 */
export type RunHandlers<H> = {
  /** Register under every key; the cleanup removes only this handler (a later attempt may own a key). */
  register: (sessionKeys: readonly (string | undefined)[], handler: H) => () => void;
  /** The handler registered under the first key that has one. */
  find: (sessionKeys: readonly string[]) => H | undefined;
  /** For tests. */
  clear: () => void;
};

export function createRunHandlers<H>(slot: string): RunHandlers<H> {
  const handlers = ((globalThis as Record<string, unknown>)[slot] ??= new Map()) as Map<string, H>;
  return {
    register(sessionKeys, handler) {
      const keys = [...new Set(sessionKeys.map((key) => key?.trim() ?? "").filter((key) => key.length > 0))];
      for (const key of keys) {
        handlers.set(key, handler);
      }
      return () => {
        for (const key of keys) {
          if (handlers.get(key) === handler) {
            handlers.delete(key);
          }
        }
      };
    },
    find(sessionKeys) {
      for (const key of sessionKeys) {
        const handler = handlers.get(key.trim());
        if (handler) {
          return handler;
        }
      }
      return undefined;
    },
    clear() {
      handlers.clear();
    },
  };
}
