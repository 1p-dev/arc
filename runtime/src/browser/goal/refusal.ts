/**
 * What the browser's refusals mean to the loop. The glue (agents/tools/
 * browser-tool.goal.ts) reads a `SIDEKICK_*` code and its details and throws
 * one of these; the loop never reads a refusal's wording.
 */

export type GoalRefusalKind =
  /** The browser cut Player One off during the request (a password manager's frame, say): the action may or may not have happened. */
  | "cut-off"
  /** The person took control and handed back: carry on from a fresh look. */
  | "handed-back"
  /** A frame from another extension keeps Player One off the page: hand back, no snapshot can be taken. */
  | "not-attachable"
  /** Take control, Stop or Pause: stop at once, never retry. */
  | "paused"
  /** The refs went stale (the extension re-attached): one new look, then on. */
  | "stale"
  /** A refusal the loop does not know, passed through. */
  | "other";

export class GoalBrowserError extends Error {
  constructor(
    readonly kind: GoalRefusalKind,
    message: string,
  ) {
    super(message);
    this.name = "GoalBrowserError";
  }
}
