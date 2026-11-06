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
 * The marker names no product: this line sits in the model's own context, and
 * a product name there is how a main agent once introduced itself as running
 * through the product (operator finding, 2026-09-03). A neutral marker never
 * needs renaming again.
 *
 * Transcripts written before the marker named no product carry one of two
 * older spellings, which every reader still recognizes (operator ruling 45,
 * private-repo/1p/plans/rename-player-one/PLAN.md: keep old spellings, write new ones).
 * They are `LEGACY_INTERNAL_CONTEXT_MARKERS` in `legacy-names.ts`; this build
 * only ever emits the neutral one.
 *
 * The UI's copy, `ui/src/lib/internal-context-marker.ts`, is pinned to this
 * module by `internal-context-marker.ui-parity.test.ts`.
 */

import { LEGACY_INTERNAL_CONTEXT_MARKERS } from "./legacy-names.js";

/** The marker the runtime emits. */
export const INTERNAL_CONTEXT_MARKER = "Runtime context (internal):";

/** Every spelling a reader recognizes, the emitted one first. */
export const INTERNAL_CONTEXT_MARKERS: readonly string[] = [
  INTERNAL_CONTEXT_MARKER,
  ...LEGACY_INTERNAL_CONTEXT_MARKERS,
];

/** Does this text already carry a runtime-context block, under any spelling? */
export function hasInternalContextMarker(text: string): boolean {
  return INTERNAL_CONTEXT_MARKERS.some((marker) => text.includes(marker));
}
