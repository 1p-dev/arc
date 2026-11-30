/**
 * One timer for the earliest time a pending operator request or contact mode
 * comes due (a question's deadline, a one-after-another step wait, or a timed
 * mode expiry), so due items are acted on within a moment rather than waiting
 * for the next minute's sweep. The minute's maintenance sweep (`setup.ts`)
 * stays as the backstop.
 *
 * Includes a bounded exponential-backoff spin guard (#676 P3-7): if `runDue()`
 * rejects or leaves a corrupt/persistently failing due row at `<= now`, the
 * timer backs off (1 s -> 2 s -> ... -> 60 s) instead of hot-looping on `0 ms`.
 *
 * Pure of the store: callers hand in `nextDue` and `runDue`.
 */

/** The longest single wait; a later deadline is reached in steps, so a clock change cannot strand it. */
const MAX_WAIT_MS = 6 * 60 * 60_000;
/** A little past the deadline, so the sweep's `deadline <= now` holds when it fires. */
const SLACK_MS = 50;
/** Initial backoff when `runDue` fails or cannot clear a due row (e.g. corrupt row). */
const MIN_STUCK_BACKOFF_MS = 1_000;
/** Upper bound on stuck-row backoff so recovery stays responsive without spinning the event loop. */
const MAX_STUCK_BACKOFF_MS = 60_000;

export type DeadlineTimerDeps = {
  /** The earliest due time among pending items (ISO), or null for none. */
  nextDue: () => string | null;
  /** Run everything that is due: expire what is past its deadline, advance what is due. */
  runDue: () => Promise<unknown>;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
};

export type DeadlineTimer = {
  /** Start following deadlines (the gateway's start). Until then `arm` does nothing. */
  start: () => void;
  stop: () => void;
  /** Set the timer for the earliest pending due time; call after an item is added or settled. */
  arm: () => void;
  /** When the timer fires next (ms since epoch), for tests. */
  nextFireAt: () => number | null;
};

export function createDeadlineTimer(deps: DeadlineTimerDeps): DeadlineTimer {
  // Read at call time, not captured: a clock swapped in later (a fake timer in a test) is the one used.
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  let started = false;
  let handle: ReturnType<typeof setTimeout> | null = null;
  let fireAt: number | null = null;
  let scheduledDueIso: string | null = null;
  let stuckCount = 0;
  let stuckDueIso: string | null = null;

  const clear = () => {
    if (handle) {
      clearTimer(handle);
    }
    handle = null;
    fireAt = null;
    scheduledDueIso = null;
  };

  const resetBackoff = () => {
    stuckCount = 0;
    stuckDueIso = null;
  };

  const computeBackoffMs = (count: number): number =>
    Math.min(MAX_STUCK_BACKOFF_MS, MIN_STUCK_BACKOFF_MS * 2 ** Math.max(0, count - 1));

  const scheduleAt = (at: number, dueIso: string, nowMs: number) => {
    clear();
    fireAt = at;
    scheduledDueIso = dueIso;
    handle = setTimer(fire, Math.max(0, at - nowMs));
    (handle as { unref?: () => void }).unref?.();
  };

  const armInternal = (fromFire: boolean, runDueRejected: boolean) => {
    if (!started) {
      return;
    }
    let iso: string | null;
    let next: number;
    try {
      iso = deps.nextDue();
      next = iso ? Date.parse(iso) : Number.NaN;
    } catch {
      if (fromFire) {
        stuckCount += 1;
        const nowMs = now();
        scheduleAt(nowMs + computeBackoffMs(stuckCount), stuckDueIso ?? "", nowMs);
      }
      return;
    }
    if (!iso || !Number.isFinite(next)) {
      resetBackoff();
      clear();
      return;
    }
    const nowMs = now();
    const rawAt = Math.min(next + SLACK_MS, nowMs + MAX_WAIT_MS);

    // Spin guard (#676 P3-7): if `runDue()` threw or returned without clearing a
    // row that is already due (`rawAt <= nowMs`), back off instead of scheduling
    // `setTimeout(..., 0)` in a tight loop.
    if (fromFire && (runDueRejected || rawAt <= nowMs)) {
      stuckCount += 1;
      stuckDueIso = iso;
      scheduleAt(nowMs + computeBackoffMs(stuckCount), iso, nowMs);
      return;
    }

    // External `arm()` while already backing off on the exact same stuck due row:
    // keep the active backoff timer rather than resetting the delay to 0.
    if (!fromFire && stuckCount > 0 && stuckDueIso === iso && rawAt <= nowMs) {
      if (handle && fireAt !== null) {
        return;
      }
      scheduleAt(nowMs + computeBackoffMs(stuckCount), iso, nowMs);
      return;
    }

    if (rawAt > nowMs || iso !== stuckDueIso) {
      resetBackoff();
    }

    // An earlier (or the same) firing is already set: it re-arms when it fires.
    if (handle && fireAt !== null && fireAt <= rawAt) {
      return;
    }
    scheduleAt(rawAt, iso, nowMs);
  };

  const fire = () => {
    const firedIso = scheduledDueIso;
    handle = null;
    fireAt = null;
    scheduledDueIso = null;
    let rejected = false;
    void deps
      .runDue()
      .catch(() => {
        rejected = true;
        if (firedIso !== null) {
          stuckDueIso = firedIso;
        }
      })
      .finally(() => armInternal(true, rejected));
  };

  return {
    start: () => {
      started = true;
      armInternal(false, false);
    },
    stop: () => {
      started = false;
      resetBackoff();
      clear();
    },
    arm: () => armInternal(false, false),
    nextFireAt: () => fireAt,
  };
}
