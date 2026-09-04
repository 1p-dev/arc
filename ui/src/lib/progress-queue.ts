// The progress line's timing and choice of next step, kept apart from the
// component so the rules can be read and tested on their own.

import type { ProgressEntry } from "./progress-entries";

/**
 * How long a step stays before the next may replace it: long enough to read.
 * A short label holds 700 ms, a long one 1.5 s, and the lengths between scale
 * linearly (operator ruling, 2026-09-04). Every kind of step, "Thinking"
 * included.
 */
export const PROGRESS_HOLD_SHORT_MS = 700;
export const PROGRESS_HOLD_LONG_MS = 1500;
/** A label this short or shorter holds the short time. */
export const PROGRESS_SHORT_LABEL_CHARS = 20;
/** A label this long or longer holds the long time. */
export const PROGRESS_LONG_LABEL_CHARS = 60;
/** Steps waiting behind the one on show; older ones are skipped past this. */
const MAX_QUEUE = 6;
/** Length of the slide-up exit; the outgoing item stays mounted this long. */
export const PROGRESS_EXIT_MS = 240;
/** Length of the blur-away when the run ends. */
export const PROGRESS_DISSOLVE_MS = 220;

/**
 * Which entry the line shows next: the steps in order, each taking its turn.
 * A line that has nothing on it yet starts at the newest step rather than
 * replaying what happened before it mounted. A transient tail ("Thinking",
 * "Writing") is only worth showing when it is the newest thing, and a queue
 * that has fallen far behind skips its oldest tool steps, keeping every note,
 * so the line never lags the run.
 */
export function pickNextEntry(
  entries: readonly ProgressEntry[],
  currentId: string | null,
): ProgressEntry | null {
  if (entries.length === 0) return null;
  const currentIndex = currentId ? entries.findIndex((entry) => entry.id === currentId) : -1;
  const newest = entries[entries.length - 1];
  if (currentIndex < 0) return newest;
  let pending = entries
    .slice(currentIndex + 1)
    .filter((entry) => !entry.transient || entry === newest);
  if (pending.length === 0) return entries[currentIndex];
  if (pending.length > MAX_QUEUE) {
    const keep = new Set<ProgressEntry>(pending.filter((entry) => entry.kind === "note"));
    for (const entry of pending.slice(-MAX_QUEUE)) keep.add(entry);
    pending = pending.filter((entry) => keep.has(entry));
  }
  return pending[0];
}

/** How long the entry on show must stay before the next may replace it. */
export function progressHoldFor(entry: ProgressEntry | null): number {
  if (!entry) return 0;
  const length = entry.label.trim().length;
  if (length <= PROGRESS_SHORT_LABEL_CHARS) return PROGRESS_HOLD_SHORT_MS;
  if (length >= PROGRESS_LONG_LABEL_CHARS) return PROGRESS_HOLD_LONG_MS;
  const span = PROGRESS_LONG_LABEL_CHARS - PROGRESS_SHORT_LABEL_CHARS;
  const extra = (length - PROGRESS_SHORT_LABEL_CHARS) / span;
  return Math.round(PROGRESS_HOLD_SHORT_MS + extra * (PROGRESS_HOLD_LONG_MS - PROGRESS_HOLD_SHORT_MS));
}
