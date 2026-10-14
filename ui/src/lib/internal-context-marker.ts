/**
 * The marker that opens the runtime's completion block (a subagent or cron
 * child finished), as the UI reads it. The runtime owns the spelling in
 * runtime/src/canon/internal-context-marker.ts; the UI is a separate build and
 * cannot import it, so this copy is pinned to it by
 * runtime/src/canon/internal-context-marker.ui-parity.test.ts.
 *
 * Matched exactly, never by a loose pattern over a product name: the emitted
 * marker names no product, and the two legacy spellings are what transcripts
 * written before the rename to Player One carry until the legacy conversion
 * rewrites them.
 */

/** The marker the runtime emits. */
export const INTERNAL_CONTEXT_MARKER = "Runtime context (internal):";

/** Spellings earlier builds emitted, read until the legacy conversion rewrites stored transcripts. */
export const LEGACY_INTERNAL_CONTEXT_MARKERS = [
  "Player One runtime context (internal):",
  "Player One runtime context (internal):",
] as const;

/** Every spelling a reader must accept, the emitted one first. */
export const INTERNAL_CONTEXT_MARKERS: readonly string[] = [INTERNAL_CONTEXT_MARKER, ...LEGACY_INTERNAL_CONTEXT_MARKERS];

/** Where the earliest marker in `text` starts, or -1. */
export function internalContextMarkerIndex(text: string): number {
  let first = -1;
  for (const marker of INTERNAL_CONTEXT_MARKERS) {
    const at = text.indexOf(marker);
    if (at !== -1 && (first === -1 || at < first)) first = at;
  }
  return first;
}

/** Does `text` open with a marker, after leading whitespace? */
export function startsWithInternalContextMarker(text: string): boolean {
  const trimmed = text.trimStart();
  return INTERNAL_CONTEXT_MARKERS.some((marker) => trimmed.startsWith(marker));
}
