/**
 * Canon fact: the marker that opens a runtime-generated block inside a turn.
 *
 * When a subagent or cron child finishes, the runtime prepends a block to the
 * parent's next user message (`agents/internal-events.ts`). The block opens
 * with a marker line, and three parties read that line back:
 *
 *   - the runtime itself, to avoid prepending the block twice
 *     (`commands/agent.ts`);
 *   - the UI, which hides the plumbing and renders a compact completion card
 *     instead of the raw block;
 *   - stored transcripts, which carry whatever was emitted at the time.
 *
 * The emitted spelling names no product (2026-10-14, the rename to Player One):
 * this line sits in the model's own context, and a product name there is how a
 * main agent once introduced itself as running "through Player One" (operator
 * finding, 2026-09-03). A neutral marker never needs renaming again.
 *
 * The two legacy spellings are still READ: stored transcripts on mai and host.example.com
 * carry them until the one-time legacy conversion rewrites those transcripts
 * (rulings 34 and 38 of planning/rename-player-one/PLAN.md). That pass deletes
 * them from here and from the UI's copy, `ui/src/lib/internal-context-marker.ts`,
 * which `internal-context-marker.ui-parity.test.ts` pins to this module.
 */

/** The marker the runtime emits. */
export const INTERNAL_CONTEXT_MARKER = "Runtime context (internal):";

/** Spellings earlier builds emitted, read until the legacy conversion rewrites stored transcripts. */
export const LEGACY_INTERNAL_CONTEXT_MARKERS = [
  "Player One runtime context (internal):",
  "Player One runtime context (internal):",
] as const;

/** Every spelling a reader must accept, the emitted one first. */
export const INTERNAL_CONTEXT_MARKERS = [INTERNAL_CONTEXT_MARKER, ...LEGACY_INTERNAL_CONTEXT_MARKERS] as const;

/** Does this text already carry a runtime-context block, under any spelling? */
export function hasInternalContextMarker(text: string): boolean {
  return INTERNAL_CONTEXT_MARKERS.some((marker) => text.includes(marker));
}
