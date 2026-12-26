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

export type ComposerQueueHeldChangedEvent = {
  sessionKey: string;
  held: boolean;
  ts: number;
};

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

function errorHeldSignature(snapshot: QueueSnapshot): string | null {
  // The whole queue is held, or one message that failed while the rest goes on.
  const items =
    snapshot.paused && snapshot.pauseReason === "error"
      ? snapshot.items
      : snapshot.items.filter((item) => item.state === "failed");
  const failed = items.find((item) => typeof item.deliveryIssue === "string" && item.deliveryIssue.trim().length > 0);
  if (!failed) {
    return null;
  }
  return `${items.length}:${failed.idempotencyKey}:${failed.deliveryIssue}`;
}

export function wireComposerQueueEvents(params: {
  subscribersOf: (sessionKey: string) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
  broadcastHeldChanged?: (payload: ComposerQueueHeldChangedEvent) => void;
  /** Sessions already error-held in SQLite before startup so a post-restart clear/resume emits `held: false`. */
  initialHeldSessions?: Iterable<string>;
}): () => void {
  const heldBySession = new Map<string, string>();
  if (params.initialHeldSessions) {
    for (const sessionKey of params.initialHeldSessions) {
      heldBySession.set(sessionKey, "__seeded__");
    }
  }
  return onComposerQueueChanged((snapshot) => {
    const connIds = params.subscribersOf(snapshot.sessionKey);
    if (connIds.size > 0) {
      params.broadcastToConnIds("chat.queue", snapshot, connIds);
    }
    if (params.broadcastHeldChanged) {
      const nextSig = errorHeldSignature(snapshot);
      const prevSig = heldBySession.get(snapshot.sessionKey) ?? null;
      if (nextSig !== prevSig) {
        if (nextSig === null) {
          heldBySession.delete(snapshot.sessionKey);
        } else {
          heldBySession.set(snapshot.sessionKey, nextSig);
        }
        params.broadcastHeldChanged({
          sessionKey: snapshot.sessionKey,
          held: nextSig !== null,
          ts: Date.now(),
        });
      }
    }
  });
}
