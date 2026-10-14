import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Steers armed for the NEXT run on a session.
 *
 * `steerIntoActiveRun` can only push into a run that is streaming at that
 * instant. Between two back-to-back turns there is no such run for a second or
 * two, and every caller's fallback is to start a turn of its own -- which
 * `runEmbeddedPiAgent` puts on the session lane (`command-queue`, concurrency
 * 1 per session) behind everything already queued there. On a receiver running
 * turns back to back that is the whole of the 0.3.196 shakedown's six late
 * teammate replies: each one waited out the lane and arrived as its own turn
 * ten to fourteen minutes after it was sent.
 *
 * Arming closes that window without inventing a second delivery path. The steer
 * is held here, in arrival order per session, and pushed through the SAME
 * `steerIntoActiveRun` batch as soon as a run on that session is steerable.
 *
 * Two properties keep it from stranding anything:
 *
 * - It is armed only when the caller can see work on the session's turn lane
 *   (`laneBusy`), so a run really is coming. An idle session never arms; its
 *   input takes its own turn immediately, exactly as before.
 * - `laneBusy` is re-read on every sweep. The moment the lane goes quiet with
 *   no run having collected the steer, the entry expires and the caller falls
 *   back to the turn it would have started anyway. `ARMED_STEER_MAX_WAIT_MS`
 *   is the backstop for a lane that stays busy without ever producing a
 *   steerable run.
 *
 * State lives in a process singleton for the same reason the pending-steer
 * registry does: the bundler may emit this module into more than one chunk, and
 * an armed steer must be visible to whichever copy sweeps it.
 */

/** Backstop for a lane that stays busy but never yields a steerable run. */
export const ARMED_STEER_MAX_WAIT_MS = 120_000;

/** How often armed steers are offered to the session's current run. */
export const ARMED_STEER_SWEEP_MS = 50;

export type ArmedSteer = {
  steerId: string;
  sessionId: string;
  /**
   * Re-attempt the exact batch the synchronous path built. True once it is on
   * pi's steering queue; the caller registers its own drain tracking there.
   */
  push: () => boolean;
  /** Whether a run on this session is still running or queued. */
  laneBusy: () => boolean;
  /** Nothing collected it: the caller falls back to its own queued turn. */
  onExpired?: () => void;
  armedAt: number;
};

const ARMED_STEER_STATE_KEY = Symbol.for("player-one.armedMidTurnSteers");

const state = resolveGlobalSingleton(ARMED_STEER_STATE_KEY, () => ({
  bySession: new Map<string, ArmedSteer[]>(),
  byId: new Map<string, string>(),
  sweeper: undefined as NodeJS.Timeout | undefined,
}));

function armedCount(): number {
  let total = 0;
  for (const entries of state.bySession.values()) {
    total += entries.length;
  }
  return total;
}

function stopSweeperIfIdle(): void {
  if (state.bySession.size > 0 || !state.sweeper) {
    return;
  }
  clearInterval(state.sweeper);
  state.sweeper = undefined;
}

function startSweeper(): void {
  if (state.sweeper) {
    return;
  }
  const timer = setInterval(() => {
    sweepArmedSteers();
  }, ARMED_STEER_SWEEP_MS);
  timer.unref?.();
  state.sweeper = timer;
}

function removeEntry(entry: ArmedSteer): void {
  state.byId.delete(entry.steerId);
  const entries = state.bySession.get(entry.sessionId);
  if (!entries) {
    return;
  }
  const index = entries.indexOf(entry);
  if (index >= 0) {
    entries.splice(index, 1);
  }
  if (entries.length === 0) {
    state.bySession.delete(entry.sessionId);
  }
}

function expire(entry: ArmedSteer, reason: string): void {
  removeEntry(entry);
  diag.debug(`armed steer expired: steerId=${entry.steerId} sessionId=${entry.sessionId} reason=${reason}`);
  try {
    entry.onExpired?.();
  } catch (err) {
    diag.debug(`armed steer expiry callback failed: steerId=${entry.steerId} ${String(err)}`);
  }
}

/**
 * Hold `entry` until a run on its session takes it. The caller has already
 * tried the synchronous push and been refused.
 */
export function armSteerForNextRun(entry: ArmedSteer): void {
  const entries = state.bySession.get(entry.sessionId) ?? [];
  entries.push(entry);
  state.bySession.set(entry.sessionId, entries);
  state.byId.set(entry.steerId, entry.sessionId);
  startSweeper();
  diag.debug(`steer armed for the next run: steerId=${entry.steerId} sessionId=${entry.sessionId}`);
}

/**
 * Drop an armed steer without expiring it. The caller is giving up on the
 * delivery itself (cancelled, or its service is stopping), so `onExpired` --
 * which means "fall back to a turn" -- must NOT fire.
 */
export function cancelArmedSteer(steerId: string): boolean {
  const sessionId = state.byId.get(steerId);
  if (!sessionId) {
    return false;
  }
  const entry = state.bySession.get(sessionId)?.find((candidate) => candidate.steerId === steerId);
  if (!entry) {
    state.byId.delete(steerId);
    return false;
  }
  removeEntry(entry);
  stopSweeperIfIdle();
  return true;
}

/**
 * Offer every armed steer to its session's current run, oldest first.
 *
 * A session stops at its first entry that cannot be pushed, so a steer armed
 * later never overtakes one armed earlier on the same session.
 */
export function sweepArmedSteers(now = Date.now()): void {
  // oxlint-disable-next-line unicorn/no-useless-spread -- snapshots: both loops delete from the collection they walk.
  for (const [sessionId, entries] of [...state.bySession]) {
    // oxlint-disable-next-line unicorn/no-useless-spread -- see above.
    for (const entry of [...entries]) {
      let pushed = false;
      try {
        pushed = entry.push();
      } catch (err) {
        diag.debug(`armed steer push failed: steerId=${entry.steerId} sessionId=${sessionId} ${String(err)}`);
        expire(entry, "push_threw");
        continue;
      }
      if (pushed) {
        removeEntry(entry);
        diag.debug(`armed steer entered a run: steerId=${entry.steerId} sessionId=${sessionId}`);
        continue;
      }
      if (now - entry.armedAt >= ARMED_STEER_MAX_WAIT_MS) {
        expire(entry, "max_wait");
        continue;
      }
      let busy = false;
      try {
        busy = entry.laneBusy();
      } catch (err) {
        diag.debug(`armed steer lane probe failed: steerId=${entry.steerId} ${String(err)}`);
      }
      if (!busy) {
        expire(entry, "lane_quiet");
        continue;
      }
      // Still waiting, and it holds the session's place in line.
      break;
    }
  }
  stopSweeperIfIdle();
}

export const __testingArmedSteers = {
  reset(): void {
    if (state.sweeper) {
      clearInterval(state.sweeper);
      state.sweeper = undefined;
    }
    state.bySession.clear();
    state.byId.clear();
  },
  size(): number {
    return armedCount();
  },
  sweep(now?: number): void {
    sweepArmedSteers(now);
  },
  hasSweeper(): boolean {
    return Boolean(state.sweeper);
  },
};
