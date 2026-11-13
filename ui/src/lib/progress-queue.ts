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
 * The filler tails ("Thinking", "Writing") say nothing a step has not, so
 * they never block a step: half a second to read, then the next step goes.
 */
export const PROGRESS_FILLER_HOLD_MS = 500;
/**
 * Queues shorten the hold so the line keeps up with the newest work: with
 * `n` steps waiting, a step holds its full time divided by `n + 1` (one
 * waiting halves it, three quarter it), and never less than this floor, so
 * even a fast burst stays readable.
 */
export const PROGRESS_HOLD_MIN_MS = 500;
/**
 * The most steps the line will ever have waiting. A deeper queue loses its
 * oldest steps at once: they are never shown on the line (the log still has
 * them), so the line jumps to the newest work and never trails far behind.
 * At this length the divided hold has already reached its floor, so skipping
 * only starts when shortening alone cannot catch up.
 */
export const PROGRESS_QUEUE_LIMIT = 4;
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
  if (pending.length > 0) return pending[0];
  // Nothing new. The step on show may be missing from this reading (the
  // overlay is rebuilt across a tools-load continuation and its tools come
  // back a moment later as durable rows); keep it on show rather than jump.
  return entries.find((entry) => entry.id === currentId) ?? null;
}

/**
 * The queued steps to skip: the oldest, as many as put the queue over its
 * limit. Nothing when the queue is within it, so a late arrival that lands
 * before the step on show (a thought with its durable row) still gets its turn.
 */
export function backlogToSkip(
  entries: readonly ProgressEntry[],
  shown: ReadonlySet<string>,
  currentId: string | null,
): ProgressEntry[] {
  const pending = entries.filter(
    (entry) => !entry.transient && entry.id !== currentId && !shown.has(entry.id),
  );
  const excess = pending.length - PROGRESS_QUEUE_LIMIT;
  return excess > 0 ? pending.slice(0, excess) : [];
}

/** How many steps wait behind the one on show: unshown, and not transient. */
export function countQueued(
  entries: readonly ProgressEntry[],
  shown: ReadonlySet<string>,
  currentId: string | null,
): number {
  let queued = 0;
  for (const entry of entries) {
    if (!entry.transient && entry.id !== currentId && !shown.has(entry.id)) queued += 1;
  }
  return queued;
}

/**
 * How long the entry on show must stay before the next may replace it: a
 * filler tail the short filler time; a real step its full time, divided by
 * one more than the steps waiting behind it, down to the floor.
 */
export function progressHoldFor(entry: ProgressEntry | null, queued = 0): number {
  if (!entry) return 0;
  if (entry.transient) return PROGRESS_FILLER_HOLD_MS;
  const hold = progressHoldForLabel(entry.label);
  return Math.max(PROGRESS_HOLD_MIN_MS, Math.round(hold / (1 + Math.max(0, queued))));
}

function progressHoldForLabel(label: string): number {
  const length = label.trim().length;
  if (length <= PROGRESS_SHORT_LABEL_CHARS) return PROGRESS_HOLD_SHORT_MS;
  if (length >= PROGRESS_LONG_LABEL_CHARS) return PROGRESS_HOLD_LONG_MS;
  const span = PROGRESS_LONG_LABEL_CHARS - PROGRESS_SHORT_LABEL_CHARS;
  const extra = (length - PROGRESS_SHORT_LABEL_CHARS) / span;
  return Math.round(PROGRESS_HOLD_SHORT_MS + extra * (PROGRESS_HOLD_LONG_MS - PROGRESS_HOLD_SHORT_MS));
}
