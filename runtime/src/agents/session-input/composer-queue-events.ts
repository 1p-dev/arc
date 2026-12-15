import type { QueueSnapshot } from "./types.js";

/**
 * Process-local event bus for live `"chat.queue"` pushes (T-1214).
 *
 * Kept tiny with zero heavy imports so `session-input` and gateway RPCs can
 * publish snapshots without pulling gateway transport code into leaf modules.
 * `server.impl.ts` wires this to `sessionMessageSubscribers` +
 * `broadcastToConnIds("chat.queue", snapshot, connIds)`.
 */

export type ComposerQueueChangedListener = (snapshot: QueueSnapshot) => void;

const listeners = new Set<ComposerQueueChangedListener>();

export function onComposerQueueChanged(listener: ComposerQueueChangedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitComposerQueueChanged(snapshot: QueueSnapshot): void {
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // One subscriber failure never blocks queue execution or other subscribers.
    }
  }
}

export function wireComposerQueueEvents(params: {
  subscribersOf: (sessionKey: string) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
}): () => void {
  return onComposerQueueChanged((snapshot) => {
    const connIds = params.subscribersOf(snapshot.sessionKey);
    if (connIds.size === 0) {
      return;
    }
    params.broadcastToConnIds("chat.queue", snapshot, connIds);
  });
}
