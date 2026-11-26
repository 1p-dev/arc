/**
 * One timer for the earliest time a pending operator request comes due (its
 * deadline, or a quiet question's reminder), so a question that runs out of
 * time is timed out within a moment of its deadline rather than at the next
 * minute's sweep: the bell, Now and the pop-up drop it and the asker is told
 * then (25 Nov 2026: an expired question stayed on Now for up to a minute while
 * an answer to it was already refused). A reminder is pushed the same way. The
 * minute's maintenance sweep (`setup.ts`) stays as the backstop.
 *
 * Pure of the store: the registry hands in how to read the next due time and
 * how to run what is due (`registry.ts`, `timeoutPastDeadline` and
 * `escalateDueReminders`).
 */

/** The longest single wait; a later deadline is reached in steps, so a clock change cannot strand it. */
const MAX_WAIT_MS = 6 * 60 * 60_000;
/** A little past the deadline, so the sweep's `deadline <= now` holds when it fires. */
const SLACK_MS = 50;

export type DeadlineTimerDeps = {
  /** The earliest due time among pending requests (ISO), or null for none. */
  nextDue: () => string | null;
  /** Run everything that is due: expire what is past its deadline, push what is past its reminder. */
  runDue: () => Promise<unknown>;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
};

export type DeadlineTimer = {
  /** Start following deadlines (the gateway's start). Until then `arm` does nothing. */
  start: () => void;
  stop: () => void;
  /** Set the timer for the earliest pending due time; call after a request is added or settled. */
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

  const clear = () => {
    if (handle) {
      clearTimer(handle);
    }
    handle = null;
    fireAt = null;
  };

  const fire = () => {
    handle = null;
    fireAt = null;
    void deps
      .runDue()
      .catch(() => undefined)
      .finally(() => arm());
  };

  const arm = () => {
    if (!started) {
      return;
    }
    let next: number;
    try {
      const iso = deps.nextDue();
      next = iso ? Date.parse(iso) : Number.NaN;
    } catch {
      return;
    }
    if (!Number.isFinite(next)) {
      clear();
      return;
    }
    const at = Math.min(next + SLACK_MS, now() + MAX_WAIT_MS);
    // An earlier (or the same) firing is already set: it re-arms when it fires.
    if (handle && fireAt !== null && fireAt <= at) {
      return;
    }
    clear();
    fireAt = at;
    handle = setTimer(fire, Math.max(0, at - now()));
    (handle as { unref?: () => void }).unref?.();
  };

  return {
    start: () => {
      started = true;
      arm();
    },
    stop: () => {
      started = false;
      clear();
    },
    arm,
    nextFireAt: () => fireAt,
  };
}
