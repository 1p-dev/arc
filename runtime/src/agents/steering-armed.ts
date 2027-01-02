import { type BackoffPolicy, computeBackoff } from "../infra/backoff.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { onEmbeddedRunSteerabilityChange } from "./pi-embedded-runner/run-steerability-signal.js";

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
 * When to sweep. The run signals when it may have become steerable (registered,
 * pi's `agent_start`, a compaction ending, cleared: `run-steerability-signal.ts`)
 * and a signal for a session holding a steer sweeps at once. Between signals a
 * poll re-checks the lane and the clock, from `ARMED_STEER_SWEEP_MS` doubling to
 * `ARMED_STEER_SWEEP_MAX_MS`, back to the bottom on every signal or new steer,
 * and never past the oldest steer's max-wait deadline. Until 2026-10-18 it was a
 * flat 50 ms poll whose every refused re-offer logged a line: 19,038 `steer batch
 * failed ... reason=not_streaming` on mai in about six hours, from one session
 * whose run sat registered but not streaming. A steer now logs once when armed
 * and once when it leaves, with how many times it was offered and why the
 * last offer was refused.
 *
 * State lives in a process singleton for the same reason the pending-steer
 * registry does: the bundler may emit this module into more than one chunk, and
 * an armed steer must be visible to whichever copy sweeps it.
 */

/** Backstop for a lane that stays busy but never yields a steerable run. */
export const ARMED_STEER_MAX_WAIT_MS = 120_000;

/** The first poll after a steer is armed or a run signals; the poll doubles from here. */
export const ARMED_STEER_SWEEP_MS = 50;

/** The longest the poll waits between two sweeps. */
export const ARMED_STEER_SWEEP_MAX_MS = 1_000;

/** The poll's name in the event-loop monitor's blocked lines. */
export const ARMED_STEER_SWEEP_TASK = "armed-steer-sweep";

const SWEEP_BACKOFF: BackoffPolicy = {
  initialMs: ARMED_STEER_SWEEP_MS,
  maxMs: ARMED_STEER_SWEEP_MAX_MS,
  factor: 2,
  jitter: 0,
};

export type ArmedSteerDropCheck = "keep" | "drop" | "defer";

export type ArmedSteer = {
  steerId: string;
  sessionId: string;
  /**
   * Re-attempt the exact batch the synchronous path built. True once it is on
   * pi's steering queue; the caller registers its own drain tracking there.
   */
  push: () => boolean;
  /**
   * Optional pre-push staleness check run before each armed re-offer (for
   * example, a `lock` `granted` notice whose claim ended or expired while
   * armed). `"drop"` removes the steer and invokes `onDropped`; `"defer"`
   * expires it fail-closed so the caller retries without pushing now.
   */
  shouldDrop?: () => ArmedSteerDropCheck;
  /** Whether a run on this session is still running or queued. */
  laneBusy: () => boolean;
  /**
   * Why the last offer was refused (`not_streaming`, `no_active_run`, ...). A
   * re-offer is refused without a line of its own, so the line the steer
   * leaves with carries it.
   */
  lastRefusal?: () => string | undefined;
  /** Nothing collected it: the caller falls back to its own queued turn. */
  onExpired?: () => void;
  /** Single-line summary recorded if this armed steer is evicted under `dropPolicy: "summarize"`. */
  summaryLine?: string;
  /** Overflow summary previously folded into this armed steer. */
  overflowSummary?: { droppedCount: number; summaryLines: string[] };
  /** Inside operator steers are never dropped or evicted by queue `cap`. */
  exemptFromCap?: boolean;
  /** When true, eviction requeues this armed steer as its own turn instead of dropping it, so summarize skips folding it. */
  requeueOnEvict?: boolean;
  /** Evicted before entering a run due to the queue `cap` / `drop` policy. */
  onDropped?: () => void | Promise<void>;
  /** Dropped before entering a run because `shouldDrop` reported it stale. */
  onStaleDropped?: () => void | Promise<void>;
  armedAt: number;
};

const ARMED_STEER_STATE_KEY = Symbol.for("player-one.armedMidTurnSteers");

const state = resolveGlobalSingleton(ARMED_STEER_STATE_KEY, () => ({
  bySession: new Map<string, ArmedSteer[]>(),
  byId: new Map<string, string>(),
  sweeper: undefined as NodeJS.Timeout | undefined,
  /** When the scheduled sweep fires; a request for a later one leaves it be. */
  sweepDueAt: 0,
  /** Polls since the last new steer or run signal: the backoff's attempt count. */
  quietSweeps: 0,
  /** Times the queue offered each steer to a run, for the line it leaves with. */
  offers: new WeakMap<ArmedSteer, number>(),
  /** The head entry currently firing `max_wait`, so a synchronous re-offer keeps its place at the front. */
  rearmingHead: undefined as { sessionId: string; steerId: string } | undefined,
  stopListening: undefined as (() => void) | undefined,
}));

function stopSweeperIfIdle(): void {
  if (state.bySession.size > 0) {
    return;
  }
  if (state.sweeper) {
    clearTimeout(state.sweeper);
    state.sweeper = undefined;
  }
  state.stopListening?.();
  state.stopListening = undefined;
  state.quietSweeps = 0;
}

/** The oldest armed steer's max-wait deadline: no poll is scheduled past it. */
function earliestDeadline(): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const entries of state.bySession.values()) {
    const head = entries[0];
    if (head && head.armedAt + ARMED_STEER_MAX_WAIT_MS < earliest) {
      earliest = head.armedAt + ARMED_STEER_MAX_WAIT_MS;
    }
  }
  return earliest;
}

/** Sweep in `delayMs`, or at the oldest steer's deadline if that is sooner. One timer, due at the earliest ask. */
function scheduleSweep(delayMs: number, now: number): void {
  const untilDeadline = earliestDeadline() - now;
  const wait = Math.max(0, Math.min(delayMs, Number.isFinite(untilDeadline) ? untilDeadline : delayMs));
  if (state.sweeper) {
    if (state.sweepDueAt <= now + wait) {
      return;
    }
    clearTimeout(state.sweeper);
  }
  state.sweepDueAt = now + wait;
  const timer = setTimeout(() => {
    state.sweeper = undefined;
    runPeriodicTask(ARMED_STEER_SWEEP_TASK, () => {
      sweepArmedSteers();
    });
  }, wait);
  timer.unref?.();
  state.sweeper = timer;
}

/** A run on a session holding an armed steer may have changed: sweep now. */
function onRunSteerabilityChange(sessionId: string): void {
  if (!state.bySession.has(sessionId)) {
    return;
  }
  state.quietSweeps = 0;
  scheduleSweep(0, Date.now());
}

function startSweeper(now: number): void {
  state.stopListening ??= onEmbeddedRunSteerabilityChange(onRunSteerabilityChange);
  state.quietSweeps = 0;
  scheduleSweep(computeBackoff(SWEEP_BACKOFF, 1), now);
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

/** How the steer's wait reads in the one line it leaves with. */
function waitSummary(entry: ArmedSteer, now: number): string {
  const lastRefusal = entry.lastRefusal?.();
  return (
    `offers=${state.offers.get(entry) ?? 0} waitedMs=${Math.max(0, now - entry.armedAt)}` +
    (lastRefusal ? ` lastRefusal=${lastRefusal}` : "")
  );
}

function expire(entry: ArmedSteer, reason: string, now: number): void {
  removeEntry(entry);
  diag.debug(
    `armed steer expired: steerId=${entry.steerId} sessionId=${entry.sessionId} reason=${reason} ${waitSummary(entry, now)}`,
  );
  const previousRearming = state.rearmingHead;
  if (reason === "max_wait") {
    state.rearmingHead = { sessionId: entry.sessionId, steerId: entry.steerId };
  }
  try {
    entry.onExpired?.();
  } catch (err) {
    diag.debug(`armed steer expiry callback failed: steerId=${entry.steerId} ${String(err)}`);
  } finally {
    state.rearmingHead = previousRearming;
  }
}

/**
 * Hold `entry` until a run on its session takes it. The caller has already
 * tried the synchronous push and been refused.
 */
export function armSteerForNextRun(entry: ArmedSteer): void {
  const entries = state.bySession.get(entry.sessionId) ?? [];
  if (state.rearmingHead?.sessionId === entry.sessionId && state.rearmingHead.steerId === entry.steerId) {
    entries.unshift(entry);
  } else {
    entries.push(entry);
  }
  state.bySession.set(entry.sessionId, entries);
  state.byId.set(entry.steerId, entry.sessionId);
  startSweeper(Date.now());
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

/** Number of cap-subject (non-exempt) steers currently armed for `sessionId`. */
export function countArmedSteersForSession(sessionId: string): number {
  const entries = state.bySession.get(sessionId);
  if (!entries) {
    return 0;
  }
  return entries.filter((entry) => entry.exemptFromCap !== true).length;
}

/**
 * Evict the oldest cap-subject (non-exempt) armed steer for `sessionId` due to
 * queue `cap`, without firing `onExpired` (its `onDropped` handles requeue).
 */
export function evictOldestArmedSteerForSession(sessionId: string): ArmedSteer | undefined {
  const entries = state.bySession.get(sessionId);
  const oldest = entries?.find((entry) => entry.exemptFromCap !== true);
  if (!oldest) {
    return undefined;
  }
  removeEntry(oldest);
  stopSweeperIfIdle();
  diag.debug(`armed steer evicted due to queue cap: steerId=${oldest.steerId} sessionId=${sessionId}`);
  if (oldest.onDropped) {
    try {
      const result = oldest.onDropped();
      if (result && typeof result.catch === "function") {
        void result.catch((err) => {
          diag.debug(`armed steer dropped callback failed: steerId=${oldest.steerId} ${String(err)}`);
        });
      }
    } catch (err) {
      diag.debug(`armed steer dropped callback failed: steerId=${oldest.steerId} ${String(err)}`);
    }
  }
  return oldest;
}

/**
 * Offer every armed steer to its session's current run, oldest first, then
 * schedule the next poll, or stop when nothing is left.
 *
 * A session stops at its first entry that cannot be pushed, so a steer armed
 * later never overtakes one armed earlier on the same session.
 */
export function sweepArmedSteers(now = Date.now()): void {
  // oxlint-disable-next-line unicorn/no-useless-spread -- snapshots: both loops delete from the collection they walk.
  for (const [sessionId, entries] of [...state.bySession]) {
    // oxlint-disable-next-line unicorn/no-useless-spread -- see above.
    for (const entry of [...entries]) {
      if (entry.shouldDrop) {
        let dropDecision: ArmedSteerDropCheck = "keep";
        try {
          dropDecision = entry.shouldDrop();
        } catch (err) {
          diag.debug(`armed steer drop check failed: steerId=${entry.steerId} sessionId=${sessionId} ${String(err)}`);
          dropDecision = "defer";
        }
        if (dropDecision === "drop") {
          removeEntry(entry);
          diag.debug(
            `armed steer dropped before push: steerId=${entry.steerId} sessionId=${sessionId} ${waitSummary(entry, now)}`,
          );
          const onStale = entry.onStaleDropped ?? entry.onDropped;
          if (onStale) {
            try {
              const result = onStale();
              if (result && typeof result.catch === "function") {
                void result.catch((err) => {
                  diag.debug(`armed steer dropped callback failed: steerId=${entry.steerId} ${String(err)}`);
                });
              }
            } catch (err) {
              diag.debug(`armed steer dropped callback failed: steerId=${entry.steerId} ${String(err)}`);
            }
          }
          continue;
        }
        if (dropDecision === "defer") {
          expire(entry, "drop_check_failed", now);
          continue;
        }
      }
      state.offers.set(entry, (state.offers.get(entry) ?? 0) + 1);
      let pushed = false;
      try {
        pushed = entry.push();
      } catch (err) {
        diag.debug(`armed steer push failed: steerId=${entry.steerId} sessionId=${sessionId} ${String(err)}`);
        expire(entry, "push_threw", now);
        continue;
      }
      if (pushed) {
        removeEntry(entry);
        diag.debug(
          `armed steer entered a run: steerId=${entry.steerId} sessionId=${sessionId} ${waitSummary(entry, now)}`,
        );
        continue;
      }
      if (now - entry.armedAt >= ARMED_STEER_MAX_WAIT_MS) {
        expire(entry, "max_wait", now);
        if (state.bySession.get(sessionId)?.[0]?.steerId === entry.steerId) {
          break;
        }
        continue;
      }
      let busy = false;
      try {
        busy = entry.laneBusy();
      } catch (err) {
        diag.debug(`armed steer lane probe failed: steerId=${entry.steerId} ${String(err)}`);
      }
      if (!busy) {
        expire(entry, "lane_quiet", now);
        continue;
      }
      // Still waiting, and it holds the session's place in line.
      break;
    }
  }
  if (state.bySession.size === 0) {
    stopSweeperIfIdle();
    return;
  }
  state.quietSweeps += 1;
  scheduleSweep(computeBackoff(SWEEP_BACKOFF, state.quietSweeps), now);
}

export const __testingArmedSteers = {
  reset(): void {
    state.bySession.clear();
    state.byId.clear();
    state.rearmingHead = undefined;
    stopSweeperIfIdle();
  },
  size(): number {
    return [...state.bySession.values()].reduce((total, entries) => total + entries.length, 0);
  },
  sweep(now?: number): void {
    sweepArmedSteers(now);
  },
  hasSweeper(): boolean {
    return Boolean(state.sweeper);
  },
};
