import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * In-flight mid-turn steers awaiting their drain seam.
 *
 * A steer is accepted into pi's steering queue immediately, but only enters
 * the run's context at the next tool-call seam (pi polls the queue after each
 * turn's tool calls). This registry bridges that gap:
 *
 * - `notifyMidTurnSteerDrained` fires when the subscriber sees the queued
 *   message's `message_start` (pi emits the SAME object by reference, so
 *   identity comparison is the drain detector).
 * - `flushPendingMidTurnSteersForSession` runs at run teardown: pi's steering
 *   queue dies with the run, so any steer that never drained would otherwise
 *   be silently lost. Callers supply `onLost` to requeue it (typically as a
 *   followup turn). A `wasDrained` predicate covers the tiny window where the
 *   drain happened but its event had not been delivered before unsubscribe.
 *
 * Durability matches the followup queue: in-memory, per-gateway-process.
 */
export type PendingMidTurnSteer = {
  steerId: string;
  sessionId: string;
  /** The exact object queued on pi's steering queue (identity token). */
  ref: object;
  onDrained?: () => void | Promise<void>;
  onLost?: () => void | Promise<void>;
};

const PENDING_STEER_STATE_KEY = Symbol.for("openclaw.pendingMidTurnSteers");

const state = resolveGlobalSingleton(PENDING_STEER_STATE_KEY, () => ({
  byId: new Map<string, PendingMidTurnSteer>(),
}));

function runCallback(label: string, steerId: string, cb?: () => void | Promise<void>): void {
  if (!cb) {
    return;
  }
  try {
    const result = cb();
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch((err) => {
        diag.debug(`mid-turn steer ${label} callback failed: steerId=${steerId} ${String(err)}`);
      });
    }
  } catch (err) {
    diag.debug(`mid-turn steer ${label} callback failed: steerId=${steerId} ${String(err)}`);
  }
}

export function registerPendingMidTurnSteer(entry: PendingMidTurnSteer): void {
  state.byId.set(entry.steerId, entry);
}

export function unregisterPendingMidTurnSteer(steerId: string): void {
  state.byId.delete(steerId);
}

/**
 * Called by the embedded-run subscriber when a user-role message_start fires.
 * Returns true when the message was a registered mid-turn steer (the event is
 * the drain signal and should not be treated as assistant output).
 */
export function notifyMidTurnSteerDrained(messageRef: unknown): boolean {
  for (const [steerId, entry] of state.byId) {
    if (entry.ref === messageRef) {
      state.byId.delete(steerId);
      runCallback("drained", steerId, entry.onDrained);
      return true;
    }
  }
  return false;
}

/**
 * Run-teardown sweep: settle every pending steer for the session. `wasDrained`
 * (typically `activeSession.messages.includes(ref)`) distinguishes a steer
 * whose drain event raced the unsubscribe from one that truly never drained.
 */
export function flushPendingMidTurnSteersForSession(
  sessionId: string,
  wasDrained?: (ref: object) => boolean,
): void {
  for (const [steerId, entry] of [...state.byId]) {
    if (entry.sessionId !== sessionId) {
      continue;
    }
    state.byId.delete(steerId);
    let drained = false;
    try {
      drained = wasDrained ? wasDrained(entry.ref) : false;
    } catch {
      drained = false;
    }
    if (drained) {
      runCallback("drained", steerId, entry.onDrained);
    } else {
      diag.debug(`mid-turn steer lost (run ended before drain): steerId=${steerId}`);
      runCallback("lost", steerId, entry.onLost);
    }
  }
}

export const __testingPendingSteers = {
  reset(): void {
    state.byId.clear();
  },
  size(): number {
    return state.byId.size;
  },
};
