// Which step the progress line shows next, and how long each stays. Pure
// rules over the entries, kept apart from the motion and the component so
// they can be read and tested on their own. Timings of the motion itself live
// in progress-line-motion.ts.

import { PROGRESS_INTERRUPTED_ID, PROGRESS_WRITING_ID, type ProgressEntry } from "./progress-entries";

/**
 * How long a step stays before the next may replace it: long enough to read.
 * A short label holds 500 ms, a long one 1.05 s, and the lengths between
 * scale linearly (700 ms and 1.5 s by the ruling of 2026-09-04, cut by
 * thirty per cent on 2026-09-06). Every kind of step, "Thinking" included.
 */
export const PROGRESS_HOLD_SHORT_MS = 500;
export const PROGRESS_HOLD_LONG_MS = 1050;
/** No hold, halved or not, is shorter than this (operator, 2026-09-06: 250 ms "is way too fast"). */
export const PROGRESS_HOLD_MIN_MS = 300;
/** A label this short or shorter holds the short time. */
export const PROGRESS_SHORT_LABEL_CHARS = 20;
/** A label this long or longer holds the long time. */
export const PROGRESS_LONG_LABEL_CHARS = 60;
/**
 * A backlog: this many steps or more waiting behind the one on show. Every
 * hold is then halved until the queue has drained, so a burst of steps
 * catches up instead of trailing the run (operator ruling, 2026-09-05).
 */
export const PROGRESS_BACKLOG_STEPS = 2;
export const PROGRESS_BACKLOG_HOLD_FACTOR = 0.5;
/**
 * The most steps the line will ever have waiting. A deeper queue loses its
 * oldest steps at once: they are never shown on the line (the log still has
 * them), so the animation jumps ahead to the last two (operator ruling,
 * 2026-09-05: "halve the holds at 2, start dropping at 3 or more").
 */
export const PROGRESS_QUEUE_LIMIT = 2;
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
 * How long the entry on show must stay before the next may replace it; half
 * as long while a backlog of PROGRESS_BACKLOG_STEPS or more waits behind it.
 */
export function progressHoldFor(entry: ProgressEntry | null, queued = 0): number {
  if (!entry) return 0;
  const hold = progressHoldForLabel(entry.label);
  const shortened = queued >= PROGRESS_BACKLOG_STEPS ? Math.round(hold * PROGRESS_BACKLOG_HOLD_FACTOR) : hold;
  return Math.max(PROGRESS_HOLD_MIN_MS, shortened);
}

function progressHoldForLabel(label: string): number {
  const length = label.trim().length;
  if (length <= PROGRESS_SHORT_LABEL_CHARS) return PROGRESS_HOLD_SHORT_MS;
  if (length >= PROGRESS_LONG_LABEL_CHARS) return PROGRESS_HOLD_LONG_MS;
  const span = PROGRESS_LONG_LABEL_CHARS - PROGRESS_SHORT_LABEL_CHARS;
  const extra = (length - PROGRESS_SHORT_LABEL_CHARS) / span;
  return Math.round(PROGRESS_HOLD_SHORT_MS + extra * (PROGRESS_HOLD_LONG_MS - PROGRESS_HOLD_SHORT_MS));
}
