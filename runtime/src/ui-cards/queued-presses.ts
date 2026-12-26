import { onComposerQueueChanged } from "../agents/session-input/composer-queue-events.js";
import type { UiInstancesStore } from "./store.js";

/**
 * The answers that wait in their chat's queue. Such an answer holds its card's lock for as long as its row is in the
 * queue (`store.pressWaitsInQueue`), and this gives the lock back once the row has gone without the answer reaching the
 * chat: the person removed it, or it was refused in the end. An answer that did arrive has moved its card to `answered`
 * by then (`watch.ts`), so there is nothing left to give back.
 *
 * Only presses that go through the queue are looked at. A press sent straight to an idle chat has no row in the queue
 * either, and its own door gives its lock back.
 */
export type QueuedPresses = {
  /** This press holds its card's lock and is on its way into the queue; its row may not be there yet. */
  entering: (press: { uiId: string; pressKey: string }) => void;
  /** Its row is in the queue, so the row going means the press has gone. */
  queued: (press: { uiId: string; pressKey: string }) => void;
  /** Does the answer that holds this card's lock wait to be sent? */
  waits: (uiId: string) => boolean;
  dispose: () => void;
};

export function createQueuedPresses(store: UiInstancesStore): QueuedPresses {
  /** By press key. */
  const presses = new Map<string, { uiId: string; queued: boolean }>();
  // The ones that were waiting when the runtime last stopped.
  for (const row of store.listPending()) {
    if (row.pressKey && store.pressWaitsInQueue(row.uiId)) {
      presses.set(row.pressKey, { uiId: row.uiId, queued: true });
    }
  }

  const holdsLock = (uiId: string, pressKey: string): boolean =>
    store.get(uiId)?.state === "pending" && store.lockInfo(uiId)?.pressKey === pressKey;

  const settle = (sessionKey: string): void => {
    for (const [pressKey, { uiId, queued }] of presses) {
      const card = store.get(uiId);
      if (card && card.sessionKey !== sessionKey) {
        continue;
      }
      if (!holdsLock(uiId, pressKey)) {
        presses.delete(pressKey);
        continue;
      }
      if (!queued || store.pressWaitsInQueue(uiId)) {
        continue;
      }
      presses.delete(pressKey);
      store.transition(uiId, "pending", "open", { pressKey: null, pendingSince: null });
    }
  };

  const stop = onComposerQueueChanged((snapshot) => settle(snapshot.sessionKey));
  return {
    entering: ({ uiId, pressKey }) => {
      presses.set(pressKey, { uiId, queued: false });
    },
    queued: ({ uiId, pressKey }) => {
      presses.set(pressKey, { uiId, queued: true });
    },
    waits: (uiId) => {
      const pressKey = store.lockInfo(uiId)?.pressKey;
      return Boolean(pressKey && presses.get(pressKey)?.uiId === uiId && holdsLock(uiId, pressKey));
    },
    dispose: () => {
      stop();
      presses.clear();
    },
  };
}
