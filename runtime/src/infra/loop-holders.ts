/**
 * Who held the event loop in the last sampling window.
 *
 * `[event-loop] blocked for 11023ms` names nobody, and that alone cost three
 * releases: every other timing in the log is WALL time measured across awaits
 * (a workspace crawl's `crawlMs`, a turn's phase timings, an RPC's response
 * time), so under congestion they all inflate together and each one reads as a
 * suspect. The 196 lane answered half of it by having the command queue report
 * per-lane task time, and the warning then named the busiest lane of the window
 * it blocked in.
 *
 * The other half is everything that is NOT a queued lane task. The 196 lane's
 * residue was a single 873-1623 ms block per burst window that named no lane,
 * was not garbage collection (worst pause 31 ms over three readings) and was not
 * the lane drain; it was named by elimination and shipped unproved, because
 * nothing in the runtime could attribute synchronous work outside the queue.
 *
 * This is that instrument, for everything the queue cannot see: a name, a count
 * and a sum, held for a single 200 ms window and drained by the monitor on every
 * tick, exactly as the queue's own per-lane accounting is. A synchronous section
 * registers under its call site AND what it did -- `system-entry:tail` and
 * `system-entry:whole-file:header_not_current` are one call site with the two
 * outcomes that matter, and the difference between them is the whole diagnosis.
 *
 * Separate from the queue's map rather than shared with it, so that
 * `process/command-queue.ts` -- a leaf every entrypoint and every plugin seam
 * pulls in -- takes no new import for a diagnostic it does not use. The monitor
 * reads both and names whichever spent more.
 *
 * Deliberately not a profiler. Two numbers per hold and a map that holds only
 * the names active in the last window is a cost the runtime can carry always --
 * and always is the only setting that helps, because nobody can arm an
 * instrument for a block they have not had yet.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type LoopHolderActivity = { name: string; holds: number; ms: number };

type LoopHolderState = {
  /**
   * On a global singleton, not in module scope: the shipped bundle is
   * code-split, and a module evaluated twice would give the recorders one map
   * and the monitor another, so the warning would name nobody in exactly the
   * build where it matters. This is the same reason the queue holds its lane
   * activity on one.
   */
  holders: Map<string, { holds: number; ms: number }>;
};

const state = resolveGlobalSingleton<LoopHolderState>(
  Symbol.for("player-one.infra.loop-holders"),
  (): LoopHolderState => ({ holders: new Map() }),
);

/** Charge `durationMs` of loop time to `name` for the current window. */
export function recordLoopHolder(name: string, durationMs: number): void {
  if (!(durationMs > 0)) {
    // A hold too short to measure is not evidence, and recording it would grow
    // the map with names that can never win.
    return;
  }
  const existing = state.holders.get(name);
  if (existing) {
    existing.holds += 1;
    existing.ms += durationMs;
    return;
  }
  state.holders.set(name, { holds: 1, ms: durationMs });
}

/**
 * Measure a synchronous section and charge it to `name`. The name may depend on
 * what happened, so it is derived from the result rather than fixed up front.
 */
export function recordLoopHolderAround<T>(name: (result: T) => string, run: () => T): T {
  const startedAt = Date.now();
  const result = run();
  recordLoopHolder(name(result), Date.now() - startedAt);
  return result;
}

/**
 * The busiest holder since the previous call, and reset. Called once per monitor
 * tick whether or not it warns, so the window is always the last tick and never
 * an unbounded accumulation.
 */
export function takeBusiestLoopHolderSinceLastRead(): LoopHolderActivity | null {
  return takeLoopHoldersSinceLastRead().busiest;
}

/**
 * The busiest holder AND the sum over every holder since the previous call, and
 * reset. The sum is what the monitor sets against the block: a 2,231 ms block
 * whose busiest section held 28 ms read as that section's block when only the
 * busiest was printed, and the sum is what says how much of it nobody tracked.
 */
export function takeLoopHoldersSinceLastRead(): { busiest: LoopHolderActivity | null; totalMs: number } {
  let best: LoopHolderActivity | null = null;
  let totalMs = 0;
  for (const [name, activity] of state.holders) {
    totalMs += activity.ms;
    if (!best || activity.ms > best.ms) {
      best = { name, holds: activity.holds, ms: activity.ms };
    }
  }
  state.holders.clear();
  return { busiest: best, totalMs };
}

/**
 * Charge every call of the named synchronous methods of `target` to
 * `<prefix>:<method>`, in place, and return `target`. For a store whose every
 * statement is synchronous on the loop (node:sqlite), so a block that one of
 * them caused names the statement rather than nobody. Two clock reads per call.
 */
export function holdLoopForMethods<T extends object>(
  target: T,
  prefix: string,
  methods: readonly (keyof T & string)[],
): T {
  for (const method of methods) {
    const original = target[method];
    if (typeof original !== "function") {
      continue;
    }
    const name = `${prefix}:${method}`;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const startedAt = Date.now();
      try {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } finally {
        recordLoopHolder(name, Date.now() - startedAt);
      }
    };
    (target as Record<string, unknown>)[method] = wrapped;
  }
  return target;
}
