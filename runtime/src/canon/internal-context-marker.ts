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
 *   - stored transcripts, which already carry whatever was emitted at the
 *     time and are never rewritten.
 *
 * The operator's finding of 2026-09-03 is why the emitted spelling changed: a
 * main agent on the reference install introduced itself as "connected to
 * Claude, through OpenClaw". No prompt text says that; this marker, sitting in
 * the model's own context, was one of the places the name came from.
 *
 * So the pair is the ordinary dual-name shape: ONE spelling is emitted, BOTH
 * are accepted for good. Renaming only the emitter would break the UI pairing;
 * renaming both sides would orphan every transcript already on disk.
 */

/** The marker the runtime emits today. */
export const INTERNAL_CONTEXT_MARKER = "Easy runtime context (internal):";

/**
 * Spellings emitted by earlier builds. Accepted for ever: a transcript is not
 * rewritten, and a peer on an older build still emits this one.
 */
export const LEGACY_INTERNAL_CONTEXT_MARKERS = ["OpenClaw runtime context (internal):"] as const;

/** Every spelling a reader must accept, canonical first. */
export const INTERNAL_CONTEXT_MARKERS = [INTERNAL_CONTEXT_MARKER, ...LEGACY_INTERNAL_CONTEXT_MARKERS] as const;

/** Does this text already carry a runtime-context block, under any spelling? */
export function hasInternalContextMarker(text: string): boolean {
  return INTERNAL_CONTEXT_MARKERS.some((marker) => text.includes(marker));
}
