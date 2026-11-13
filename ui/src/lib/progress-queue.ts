// Which step the progress line shows next, and how long each stays. Pure
// rules over the entries, kept apart from the motion and the component so
// they can be read and tested on their own. Timings of the motion itself live
// in progress-line-motion.ts.

import { PROGRESS_INTERRUPTED_ID, PROGRESS_WRITING_ID, type ProgressEntry } from "./progress-entries";

/**
 * The line's timing rules, all here. A real step (a command, a tool, a file
 * being read, a note) is what the operator came to see, and commands come and
 * go in a blink, so each one hangs on the line long enough to read before
 * anything replaces it: 2.5 s for a short label, 3 s for a long one, scaling
 * between (operator, 2026-11-13: the line said "Thinking" almost all the time
 * because real steps held half a second, 2026-09-04). The line therefore falls
 * back to "Thinking" only after a step has had its hold with nothing newer.
 */
export const PROGRESS_HOLD_SHORT_MS = 2500;
export const PROGRESS_HOLD_LONG_MS = 3000;
/** A label this short or shorter holds the short time. */
export const PROGRESS_SHORT_LABEL_CHARS = 20;
/** A label this long or longer holds the long time. */
export const PROGRESS_LONG_LABEL_CHARS = 60;
/**
 * Fast: half a second, to read and no more. It is the hold of a filler step
 * (the "Thinking" and "Writing" tails and the model's own thoughts, which say
 * nothing a command has not), so a filler never blocks real work. It is also
 * the hold of every step in a long queue, so a burst of work goes by quickly
 * and the app looks fast (operator, 2026-11-13).
 */
export const PROGRESS_FAST_HOLD_MS = 500;
/**
 * A long queue: this many real steps waiting behind the one on show. Only
 * real steps count; fillers waiting never make a queue long, and when it is
 * long they are the first to go (skipped, before any real step is).
 */
export const PROGRESS_LONG_QUEUE_STEPS = 3;
/**
 * The most real steps the line will ever have waiting. Past this the oldest
 * real steps are dropped too (the log still has them), so the line jumps to
 * the newest work and never trails far behind.
 */
export const PROGRESS_QUEUE_LIMIT = 4;
/**
 * A real step that has waited this long since it arrived is shown next,
 * ahead of the others, so no step sits unseen while the queue churns. It
 * never applies to fillers, which only ever wait their turn.
 */
export const PROGRESS_STALE_STEP_MS = 5000;
/**
 * How long a finished answer must have sat under a run that goes on before
 * the line comes back saying "In progress": the durable row of a reply's
 * last message lands a moment before the run's end frame, and that moment
 * must not flash the line.
 */
export const PROGRESS_IN_PROGRESS_GRACE_MS = 1000;
/**
 * Which entry the line shows next: every step it has not shown yet, in order,
 * each taking its turn (operator ruling: the activity is the point, so a
 * burst of steps plays out even if the line runs behind the run). "Not shown
 * yet" rather than "after the current one": a thought reaches the card with
 * its durable row a moment after the tool it preceded, so it lands before the
 * step on show and would otherwise never get its turn. Two exceptions. A
 * line with nothing shown yet starts at the newest step rather than replaying
 * what happened before it mounted. And once the answer itself is streaming,
 * whatever is still queued is dropped and the line says so (the result
 * pre-empts the steps); a transient tail is otherwise only worth showing when
 * it is the newest thing.
 */
export function pickNextEntry(
  entries: readonly ProgressEntry[],
  shown: ReadonlySet<string>,
  currentId: string | null,
  /** When each entry first reached the line, and what time it is: a real step
   *  older than PROGRESS_STALE_STEP_MS goes first. */
  arrivals?: { at: ReadonlyMap<string, number>; now: number },
): ProgressEntry | null {
  if (entries.length === 0) return null;
  const newest = entries[entries.length - 1];
  if (!currentId) return newest;
  if (newest.id === PROGRESS_WRITING_ID || newest.id === PROGRESS_INTERRUPTED_ID) return newest;
  // A transient tail ("Thinking") can come round again: it is due whenever
  // it is the newest thing and not already on show, however often it has
  // been shown before.
  const pending = entries.filter((entry) =>
    entry.transient ? entry === newest && entry.id !== currentId : !shown.has(entry.id),
  );
  if (pending.length > 0) {
    const stale = arrivals
      ? pending.find(
          (entry) =>
            !isFiller(entry) && arrivals.now - (arrivals.at.get(entry.id) ?? arrivals.now) > PROGRESS_STALE_STEP_MS,
        )
      : undefined;
    return stale ?? pending[0];
  }
  // Nothing new. The step on show may be missing from this reading (the
  // overlay is rebuilt across a tools-load continuation and its tools come
  // back a moment later as durable rows); keep it on show rather than jump.
  return entries.find((entry) => entry.id === currentId) ?? null;
}

/** A step that says nothing a command has not: the tails and the model's thoughts. */
export function isFiller(entry: ProgressEntry): boolean {
  return Boolean(entry.transient) || entry.kind === "thinking";
}

/**
 * The queued steps to skip. Nothing while the queue is short (a late arrival
 * that lands before the step on show, a thought with its durable row, still
 * gets its turn). Once real steps queue up to PROGRESS_LONG_QUEUE_STEPS, the
 * waiting fillers go first, and then, only if the real steps are still over
 * PROGRESS_QUEUE_LIMIT, the oldest of those.
 */
export function backlogToSkip(
  entries: readonly ProgressEntry[],
  shown: ReadonlySet<string>,
  currentId: string | null,
): ProgressEntry[] {
  const pending = entries.filter(
    (entry) => !entry.transient && entry.id !== currentId && !shown.has(entry.id),
  );
  const real = pending.filter((entry) => !isFiller(entry));
  if (real.length < PROGRESS_LONG_QUEUE_STEPS) return [];
  const excess = real.length - PROGRESS_QUEUE_LIMIT;
  return [...pending.filter(isFiller), ...(excess > 0 ? real.slice(0, excess) : [])];
}

/** How many real steps wait behind the one on show (fillers never count). */
export function countQueued(
  entries: readonly ProgressEntry[],
  shown: ReadonlySet<string>,
  currentId: string | null,
): number {
  let queued = 0;
  for (const entry of entries) {
    if (!isFiller(entry) && entry.id !== currentId && !shown.has(entry.id)) queued += 1;
  }
  return queued;
}

/**
 * How long the entry on show must stay before the next may replace it: a
 * filler, or any step in a long queue, the fast hold; otherwise a real
 * step its full time.
 */
export function progressHoldFor(entry: ProgressEntry | null, queued = 0): number {
  if (!entry) return 0;
  if (isFiller(entry) || queued >= PROGRESS_LONG_QUEUE_STEPS) return PROGRESS_FAST_HOLD_MS;
  return progressHoldForLabel(entry.label);
}

function progressHoldForLabel(label: string): number {
  const length = label.trim().length;
  if (length <= PROGRESS_SHORT_LABEL_CHARS) return PROGRESS_HOLD_SHORT_MS;
  if (length >= PROGRESS_LONG_LABEL_CHARS) return PROGRESS_HOLD_LONG_MS;
  const span = PROGRESS_LONG_LABEL_CHARS - PROGRESS_SHORT_LABEL_CHARS;
  const extra = (length - PROGRESS_SHORT_LABEL_CHARS) / span;
  return Math.round(PROGRESS_HOLD_SHORT_MS + extra * (PROGRESS_HOLD_LONG_MS - PROGRESS_HOLD_SHORT_MS));
}
