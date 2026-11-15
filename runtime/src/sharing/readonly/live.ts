/**
 * Live: a read-only copy that follows its chat (Frank, 2026-11-15: "so they
 * can see changes too if the sharer agrees").
 *
 * The same mechanism as Update copy, run for the operator: when a turn in the
 * chat ends, each of its Live copies is taken again with its own settings,
 * through the same content rules and the same mask, read afresh each time. A
 * copy is taken again at most once every `READONLY_LIVE_REFRESH_MS` (turn ends
 * inside that window wait for its end, and a burst of them is one refresh),
 * never on a reader's request. The public page reloads itself by a meta
 * refresh while the copy is Live.
 */

import { onAgentEvent } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { listLiveReadonlyCopiesForSession } from "./store.js";
import { READONLY_LIVE_REFRESH_MS } from "./types.js";

const log = createSubsystemLogger("sharing");

/** A turn end waits this long before its refresh, so its last entries are on disk. */
const SETTLE_MS = 1_500;

export type ReadonlyLiveDeps = {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  /** The open Live copies of a chat. */
  listLive: (sessionKey: string) => ReadonlyArray<{ localId: string }>;
  /** Take one copy again; a refusal or a failure is the copy's own, and is logged. */
  refresh: (localId: string) => Promise<void>;
  intervalMs?: number;
};

export type ReadonlyLiveRefresher = {
  /** A turn in this chat ended: its Live copies are taken again, no sooner than the interval allows. */
  noteTurnEnded: (sessionKey: string) => void;
  stop: () => void;
};

export function createReadonlyLiveRefresher(deps: ReadonlyLiveDeps): ReadonlyLiveRefresher {
  const interval = deps.intervalMs ?? READONLY_LIVE_REFRESH_MS;
  const lastAt = new Map<string, number>();
  const pending = new Map<string, unknown>();

  const run = (localId: string) => {
    pending.delete(localId);
    lastAt.set(localId, deps.now());
    void deps.refresh(localId).catch((error: unknown) => {
      log.warn(`evt=share-readonly-live-refresh-failed copy=${localId}: ${String(error)}`);
    });
  };

  return {
    noteTurnEnded(sessionKey) {
      for (const copy of deps.listLive(sessionKey)) {
        if (pending.has(copy.localId)) {
          continue;
        }
        const since = deps.now() - (lastAt.get(copy.localId) ?? Number.NEGATIVE_INFINITY);
        const wait = Math.max(SETTLE_MS, interval - since);
        pending.set(
          copy.localId,
          deps.setTimer(() => run(copy.localId), wait),
        );
      }
    },
    stop() {
      for (const timer of pending.values()) {
        deps.clearTimer(timer);
      }
      pending.clear();
    },
  };
}

/** Listen for turn ends and keep every Live copy following its chat. */
export function startReadonlyLive(refresh: (localId: string) => Promise<void>): () => void {
  const refresher = createReadonlyLiveRefresher({
    now: Date.now,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    listLive: listLiveReadonlyCopiesForSession,
    refresh,
  });
  const unsubscribe = onAgentEvent((event) => {
    if (event.stream !== "lifecycle" || !event.sessionKey) {
      return;
    }
    if (event.data.phase === "end" || event.data.phase === "error") {
      refresher.noteTurnEnded(normalizeSessionKey(event.sessionKey));
    }
  });
  return () => {
    unsubscribe();
    refresher.stop();
  };
}
