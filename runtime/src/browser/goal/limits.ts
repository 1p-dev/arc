/**
 * The goal loop's numbers (private-repo/1p/plans/browser-locate/sections/05-goal.md).
 * The thresholds are the plan's, kept by the offline benchmark on Jev 1.13.0
 * (scripts/probes/browser-goal/RESULTS.md, 2026-11-13): no committing press and
 * no false done over 1,235 single-state decisions and 404 task runs. The caps
 * are Frank's ruling (16 actions a call) plus the benchmark's page and time caps.
 */

export const GOAL_THRESHOLDS = {
  /** The page speaks to an AI reader at this probability or more: stop before any click. */
  injected: 0.5,
  /** The page shows what the agent said done looks like. */
  done: 0.7,
  /** The task cannot go on without something it was not given. */
  needs: 0.7,
  /** A value key's field wins at this probability or more. */
  field: 0.5,
  /** The next control wins at this probability, and by `margin` over the runner-up (drift is about 0.05). */
  next: 0.6,
  margin: 0.1,
  /** Pressing the chosen control would pay, order, send, delete or publish: stop at this or more. */
  commit: 0.3,
} as const;

export const GOAL_CAPS = {
  /** Frank's ruling: at most 16 actions a call (a fill counts one per field). */
  actions: 16,
  pageChanges: 10,
  wallMs: 90_000,
  rounds: 40,
  /** Cut-offs by the browser, and stale refs, the loop recovers from before it stops. */
  recoveries: 2,
  /**
   * Controls offered to the next-click question. One request carries 254 and the rest go in parts
   * (locate's split, never a cut), so this is the page past which the words of the goal choose what is
   * offered, as locate's shortlist does: three requests' worth, which keeps a call to a handful of parts.
   */
  options: 762,
} as const;

/**
 * Dialog-first scoping, OFF by default. While a dialog is open, only its own
 * controls are offered and one line says that dismissing it counts as
 * progress. The benchmark took both banner tasks from 0 of 3 to 3 of 3 with it,
 * but built it after seeing the failures on its own fixtures, so it counts
 * only once real banners pass (another lane is testing that). Turn it on here.
 */
export const GOAL_DIALOG_SCOPING = false;
