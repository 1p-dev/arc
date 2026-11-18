import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { EmbeddedSteerWithdrawal } from "./pi-embedded-runner/runs.js";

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
 * - `withdrawPendingMidTurnSteer` takes a steer back out of its run before the
 *   drain, when its sender asks (the person's Remove on a delivering row). It
 *   settles through `onWithdrawn`, and then neither of the two above fires.
 *
 * Durability matches the followup queue: in-memory, per-gateway-process.
 */
/**
 * Why a pending steer settled as "lost" (never drained into the run):
 * - "ended": the run finished naturally before reaching a tool-call seam. The
 *   user still wants the message addressed, so the caller requeues it.
 * - "aborted": the user pressed Stop (or the run timed out). Stop means stop --
 *   the caller must NOT requeue/restart; the client holds the message in its
 *   paused queue and the user resumes it when they want.
 */
export type MidTurnSteerLostReason = "ended" | "aborted";

export type PendingMidTurnSteer = {
  steerId: string;
  sessionId: string;
  /** The exact object queued on pi's steering queue (identity token). */
  ref: object;
  /**
   * Every message of the batch, `ref` included: the steered message and any
   * guidance or notes pushed with it. A withdrawal takes all of them or none.
   * Absent, the batch is `ref` alone.
   */
  refs?: readonly object[];
  onDrained?: () => void | Promise<void>;
  onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
  /** The steer was taken back before pi read it: nothing of it reached the model or the transcript. */
  onWithdrawn?: () => void | Promise<void>;
};

/** `EmbeddedSteerWithdrawal`, or `unknown` when no steer with that id is pending or was read here. */
export type MidTurnSteerWithdrawal = EmbeddedSteerWithdrawal | "unknown";

/**
 * How many drained steer ids are remembered, so a withdrawal that arrives just
 * after the drain answers "read" rather than "unknown". The client clears its
 * row when the drained record reaches it, a moment later; a few hundred covers
 * every chat's last few seconds many times over.
 */
const READ_STEER_MEMORY = 512;

const PENDING_STEER_STATE_KEY = Symbol.for("player-one.pendingMidTurnSteers");

const state = resolveGlobalSingleton(PENDING_STEER_STATE_KEY, () => ({
  byId: new Map<string, PendingMidTurnSteer>(),
  readIds: new Set<string>(),
}));

function rememberRead(steerId: string): void {
  state.readIds.delete(steerId);
  state.readIds.add(steerId);
  if (state.readIds.size > READ_STEER_MEMORY) {
    const oldest = state.readIds.values().next().value;
    if (oldest !== undefined) {
      state.readIds.delete(oldest);
    }
  }
}

function runCallback(label: string, steerId: string, cb?: () => void | Promise<void>): void {
  if (!cb) {
    return;
  }
  try {
    const result = cb();
    if (result && typeof result.catch === "function") {
      void result.catch((err) => {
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
      rememberRead(steerId);
      runCallback("drained", steerId, entry.onDrained);
      return true;
    }
  }
  return false;
}

/** Whether the steer `steerId` drained into its run lately (`READ_STEER_MEMORY`). Changes nothing. */
export function wasMidTurnSteerRead(steerId: string): boolean {
  return state.readIds.has(steerId);
}

/**
 * Take the pending steer `steerId` back out of its run, if the run has not
 * read it yet. `withdraw` is the run registry's `withdrawEmbeddedPiSteer`,
 * passed in so this registry needs no run handles.
 *
 * Synchronous from lookup to settlement: the entry is looked up, the batch is
 * taken out of pi's queue and the entry removed in one step, so a drain cannot
 * land between them, and a withdrawn steer can never also settle as drained or
 * lost. Only "withdrawn" settles the steer; every other answer leaves it as it
 * was, for its drain or the run's teardown to settle.
 */
export function withdrawPendingMidTurnSteer(
  steerId: string,
  withdraw: (refs: readonly object[]) => EmbeddedSteerWithdrawal,
): MidTurnSteerWithdrawal {
  const entry = state.byId.get(steerId);
  if (!entry) {
    return state.readIds.has(steerId) ? "read" : "unknown";
  }
  const outcome = withdraw(entry.refs ?? [entry.ref]);
  if (outcome === "withdrawn") {
    state.byId.delete(steerId);
    diag.debug(`mid-turn steer withdrawn before drain: steerId=${steerId}`);
    runCallback("withdrawn", steerId, entry.onWithdrawn);
  }
  return outcome;
}

/**
 * Run-teardown sweep: settle every pending steer for the session. `wasDrained`
 * (typically `activeSession.messages.includes(ref)`) distinguishes a steer
 * whose drain event raced the unsubscribe from one that truly never drained.
 * `aborted` is true when the run ended because the user pressed Stop (or it
 * timed out); it is forwarded to `onLost` so the caller pauses instead of
 * requeuing (see MidTurnSteerLostReason).
 */
export function flushPendingMidTurnSteersForSession(
  sessionId: string,
  wasDrained?: (ref: object) => boolean,
  aborted = false,
): void {
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop deletes from `state.byId` while walking it.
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
      rememberRead(steerId);
      runCallback("drained", steerId, entry.onDrained);
    } else {
      const reason: MidTurnSteerLostReason = aborted ? "aborted" : "ended";
      diag.debug(`mid-turn steer lost (run ended before drain): steerId=${steerId} reason=${reason}`);
      const onLost = entry.onLost;
      runCallback("lost", steerId, onLost ? () => onLost(reason) : undefined);
    }
  }
}

export const __testingPendingSteers = {
  reset(): void {
    state.byId.clear();
    state.readIds.clear();
  },
  size(): number {
    return state.byId.size;
  },
};
