/**
 * The old instance's refusal of a move RPC or listing call, in its own module
 * so the seams (`deps.ts`) can raise it without loading the move's source
 * half: `source.ts` imports `deps.ts`, and a lazy import of `source.ts` from
 * there would be one the bundle cannot keep lazy (it is loaded eagerly
 * through `consumer.ts` and `gateway.ts` anyway).
 */

import type { MoveRefusalDetail } from "../full-contracts.js";

/** An RPC or listing refusal: a code the UI and the `backup-move` skill word, and plain text for a log. */
export class MoveSourceError extends Error {
  constructor(
    /** A `MoveRefusal`, a lane 4 re-check code, or `unavailable` / `not_found`. */
    readonly code: string,
    message: string,
    readonly detail: MoveRefusalDetail | null = null,
  ) {
    super(message);
    this.name = "MoveSourceError";
  }
}
