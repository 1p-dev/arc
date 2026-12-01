/**
 * The seam every periodic task in the runtime goes through, so that a block on a
 * timer's cadence names the timer.
 *
 * tenant-1a2b3c4e on 0.3.213 carried a block on a strict 30 second cadence, landing
 * at 32 and 2 seconds past each minute, over a 40 minute window:
 *
 *   07:19:32 397ms cpu=65%   07:20:32 205ms cpu=83%   07:21:32 268ms cpu=85%
 *   07:22:02 294ms cpu=46%   07:22:32 421ms cpu=96%   07:23:03 299ms cpu=69%
 *   07:23:32 453ms cpu=84%   07:24:32 272ms cpu=86%
 *
 * The CPU clause added in 0.3.211 says these are real synchronous work -- 46 to
 * 96 per cent of each window is this process running -- and not one of them
 * names a holder, because `recordLoopHolder` had two call sites in the whole
 * runtime and neither is on a timer. A cadence that exact is a `setInterval`,
 * and the runtime has no scheduler to ask: every periodic task calls
 * `setInterval` for itself, in its own module (`server-constants.ts` says as
 * much where it picks prime periods to keep them from colliding, and points at
 * #404 for the sequential scheduler that would fix it properly). So the seam
 * they share is not a scheduler; it is the timer callback itself, and this is a
 * wrapper for it.
 *
 * The gateway's maintenance jobs have since moved onto one sequential scheduler
 * (`gateway/maintenance-scheduler.ts`, #13, which the old tracker filed as
 * #404). Each of their runs still goes through `runPeriodicTask` here, so the
 * accounting below is unchanged for them.
 *
 * TWO measurements, because a timer can hold the loop in two shapes and only one
 * of them is a holder:
 *
 * 1. The SYNCHRONOUS PREFIX of every tick, charged to `timer:<name>` in the
 *    loop-holder map. This is the same measurement, taken the same way, as the
 *    command queue's per-task `syncMs`: call the task, read the clock before
 *    awaiting it. For a tick whose body is synchronous -- a map sweep, a prune,
 *    a whole-file parse -- the prefix IS the tick, and a block on its cadence now
 *    arrives with `busiest synchronous section: timer:<name>`.
 *
 *    It is a floor, not a total. Work between two of the tick's awaits is loop
 *    time this cannot see, exactly as the queue's prefix cannot see it.
 *
 * 2. WHICH TASKS WERE RUNNING at all, drained per monitor window as a set of
 *    names. This is the half the prefix misses: `flow-cron-scan` awaits its
 *    subscription list before it parses a single cron expression, so its
 *    synchronous work is in a continuation and its prefix is nothing. A name in
 *    this set is WALL-time evidence -- "a tick of this task was open across the
 *    window that blocked" -- and it is deliberately reported as its own clause
 *    rather than folded into the holder map, because charging wall time to a
 *    holder would let an awaiting task outbid the synchronous section that
 *    actually held the loop. It is read against the CPU clause: an in-flight
 *    name on a window that burned 96 per cent CPU is a suspect, and the same
 *    name on a window that burned 3 per cent is a task that was merely waiting.
 *
 * Deliberately not a profiler, for the same reason the holder map is not: two
 * clock reads and a set insertion per tick, over a runtime whose busiest timer
 * fires twice a minute, is a cost that can be carried always -- and always is
 * the only setting that helps, because nobody can arm an instrument for a block
 * they have not had yet.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { recordLoopHolder } from "./loop-holders.js";

type PeriodicTaskState = {
  /**
   * Names whose tick started since the monitor last read, whether or not it has
   * finished. Cleared on every read, like the holder map.
   */
  ran: Set<string>;
  /**
   * Names with at least one tick still open, and how many. NOT cleared on a
   * read: a task that is still running belongs on the next window's line too,
   * which is the whole point of reporting it -- a slow tick spans many windows
   * and the block can land in any of them.
   */
  inFlight: Map<string, number>;
  /**
   * When each task's last tick started (wall clock). Never cleared by a read: the
   * steady-state profiler's context line says how long ago each ran, so a task
   * whose period matches a block's cadence shows itself (T-1480b818ebe6).
   * Optional for a state built by an older evaluation.
   */
  lastStartedAt?: Map<string, number>;
};

const state = resolveGlobalSingleton<PeriodicTaskState>(
  // On a global singleton, not module scope: the shipped bundle is code-split,
  // and a module evaluated twice would give the timers one set and the monitor
  // another, so the line would name nobody in exactly the build where it
  // matters. Same reason as the holder map and the queue's lane activity.
  Symbol.for("player-one.infra.periodic-tasks"),
  (): PeriodicTaskState => ({ ran: new Set(), inFlight: new Map() }),
);

function markSettled(name: string): void {
  const open = state.inFlight.get(name);
  if (open === undefined) {
    return;
  }
  if (open <= 1) {
    state.inFlight.delete(name);
    return;
  }
  state.inFlight.set(name, open - 1);
}

/**
 * Run one tick of a periodic task under `name`, and return whatever it returned.
 *
 * For a task the runtime schedules with `setInterval`, prefer
 * `startPeriodicTask` below; this is the same instrument for the ones that
 * cannot use it -- a self-rescheduling `setTimeout` chain, or a timer whose
 * period changes between ticks.
 *
 * `name` names the WORK, not the file: `usage-retention-prune`, not
 * `server-maintenance-timer-6`. The reader of a blocked line has the log and
 * nothing else.
 *
 * A task that returns a promise must handle its own errors or pass `onError`.
 * The seam attaches a settle handler to know when the tick ended, which would
 * otherwise mark a rejection as handled and swallow it; when no `onError` is
 * given the rejection is re-raised on a fresh promise so that the process still
 * reports it exactly as it did before the tick was wrapped.
 */
export function runPeriodicTask<T>(name: string, run: () => T, onError?: (err: unknown) => void): T {
  state.ran.add(name);
  const startedAt = Date.now();
  (state.lastStartedAt ??= new Map()).set(name, startedAt);
  let pending: T;
  try {
    pending = run();
  } catch (err) {
    // A tick that throws on the spot held the loop for everything it did before
    // throwing, and that is the whole tick.
    recordLoopHolder(`timer:${name}`, Date.now() - startedAt);
    throw err;
  }
  recordLoopHolder(`timer:${name}`, Date.now() - startedAt);
  if (typeof (pending as { then?: unknown } | null | undefined)?.then === "function") {
    const open = state.inFlight.get(name) ?? 0;
    state.inFlight.set(name, open + 1);
    (pending as unknown as Promise<unknown>).then(
      () => markSettled(name),
      (err: unknown) => {
        markSettled(name);
        if (onError) {
          onError(err);
          return;
        }
        void Promise.reject(err);
      },
    );
  }
  return pending;
}

/**
 * Start a periodic task on `intervalMs` with every tick instrumented.
 *
 * A drop-in for `setInterval`: it returns the same handle, so a caller that
 * clears its timer on shutdown keeps doing so unchanged. `unref` is opt-in
 * rather than the default, because whether a timer may hold the process open is
 * a decision each call site already made and this seam must not quietly change
 * it.
 */
export function startPeriodicTask(opts: {
  name: string;
  intervalMs: number;
  run: () => unknown;
  onError?: (err: unknown) => void;
  unref?: boolean;
}): ReturnType<typeof setInterval> {
  const handle = setInterval(() => {
    runPeriodicTask(opts.name, opts.run, opts.onError);
  }, opts.intervalMs);
  if (opts.unref) {
    handle.unref?.();
  }
  return handle;
}

/**
 * The periodic tasks that ran, or were still running, since the previous call.
 * Read once per monitor tick whether or not it warns, for the same reason the
 * holder map is drained there: the line has to describe the last sampling
 * window, and a set read only when it warns would describe everything since the
 * previous block.
 *
 * Sorted, so that two lines listing the same tasks read as the same line.
 */
export function takePeriodicTasksSinceLastRead(): string[] {
  const names = new Set(state.ran);
  for (const name of state.inFlight.keys()) {
    names.add(name);
  }
  state.ran.clear();
  return [...names].toSorted();
}

/** Each task that has ticked, and how long ago its last tick started, most recent first. Reads, never drains. */
export function periodicTaskLastStarts(nowMs = Date.now()): Array<{ name: string; sinceMs: number }> {
  return [...(state.lastStartedAt ?? new Map<string, number>())]
    .map(([name, at]) => ({ name, sinceMs: Math.max(0, nowMs - at) }))
    .toSorted((a, b) => a.sinceMs - b.sinceMs);
}

/** Drop all accounting. Tests only: a leaked in-flight name would leak into the next case. */
export function __resetPeriodicTasksForTest(): void {
  state.ran.clear();
  state.inFlight.clear();
  state.lastStartedAt?.clear();
}
