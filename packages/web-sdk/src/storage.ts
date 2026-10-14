/**
 * Where a conversation is remembered between page loads.
 *
 * The adapter uses the Web Storage method names, so `localStorage` and
 * `sessionStorage` are adapters as they are. Each method may also return a
 * promise, for stores that are asynchronous (IndexedDB, a KV binding, a file).
 */
export interface StorageAdapter {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

/** A store that lives as long as the process or page does. */
export function memoryStorage(): StorageAdapter {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

/**
 * One memory store per process, so two agents connected without storage in the
 * same process still share what they remember, as two on one page share
 * `localStorage`.
 */
const processMemory = memoryStorage();

/**
 * `localStorage` when this environment has one that works, else memory.
 *
 * Probed with a write, because a browser with storage blocked, a private
 * window or a sandboxed frame can expose the object and throw on use.
 */
export function defaultStorage(): StorageAdapter {
  try {
    const local = (globalThis as { localStorage?: StorageAdapter }).localStorage;
    if (local) {
      const probe = "player-one-web-sdk/probe";
      local.setItem(probe, "1");
      local.removeItem(probe);
      return local;
    }
  } catch {
    // Present but unusable: fall through to memory.
  }
  return processMemory;
}

const PREFIX = "player-one-web-sdk/v1";

/** The key one conversation on one link is remembered under. */
export function conversationStorageKey(linkUrl: string, conversationKey: string | undefined): string {
  return `${PREFIX}/conversation/${encodeURIComponent(conversationKey ?? "")}/${linkUrl}`;
}

/** The key this browser's visitor id is remembered under: one per Player One instance. */
export function visitorStorageKey(linkOrigin: string): string {
  return `${PREFIX}/visitor/${linkOrigin}`;
}

/** What is remembered about one conversation. */
export type StoredConversation = {
  /** The server-issued conversation id: holding it continues the conversation. */
  contextId: string;
  /** The task a reply is still coming on, if any. */
  taskId?: string;
};

export async function readConversation(
  storage: StorageAdapter,
  key: string,
): Promise<StoredConversation | undefined> {
  const raw = await storage.getItem(key);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { contextId?: unknown; taskId?: unknown };
    if (typeof parsed.contextId !== "string" || !parsed.contextId) return undefined;
    return {
      contextId: parsed.contextId,
      ...(typeof parsed.taskId === "string" && parsed.taskId ? { taskId: parsed.taskId } : {}),
    };
  } catch {
    // Not ours, or damaged: the same as nothing stored.
    return undefined;
  }
}

export async function writeConversation(
  storage: StorageAdapter,
  key: string,
  value: StoredConversation,
): Promise<void> {
  await storage.setItem(
    key,
    JSON.stringify({ contextId: value.contextId, ...(value.taskId ? { taskId: value.taskId } : {}) }),
  );
}
