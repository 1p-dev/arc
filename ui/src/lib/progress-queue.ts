// The progress line's timing and choice of next step, kept apart from the
// component so the rules can be read and tested on their own.

import type { ProgressEntry } from "./progress-entries";

/** How long an agent-written note stays before the next step may replace it. */
export const PROGRESS_NOTE_HOLD_MS = 1000;
/**
 * The least any step stays, "Thinking" included, so a burst of them still
 * reads as activity rather than a flicker (operator ruling, 2026-09-04).
 */
export const PROGRESS_STEP_HOLD_MS = 500;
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
  return entry.kind === "note" && !entry.transient ? PROGRESS_NOTE_HOLD_MS : PROGRESS_STEP_HOLD_MS;
}
