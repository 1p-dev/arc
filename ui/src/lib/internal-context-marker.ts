/**
 * The marker that opens the runtime's completion block (a subagent or cron
 * child finished), as the UI reads it. The runtime owns the spelling in
 * runtime/src/canon/internal-context-marker.ts; the UI is a separate build and
 * cannot import it, so this copy is pinned to it by
 * runtime/src/canon/internal-context-marker.ui-parity.test.ts.
 *
 * Matched exactly, never by a loose pattern over a product name.
 */

/** The marker the runtime emits. */
export const INTERNAL_CONTEXT_MARKER = "Runtime context (internal):";

/** Where the marker in `text` starts, or -1. */
export function internalContextMarkerIndex(text: string): number {
  return text.indexOf(INTERNAL_CONTEXT_MARKER);
}

/** Does `text` open with the marker, after leading whitespace? */
export function startsWithInternalContextMarker(text: string): boolean {
  return text.trimStart().startsWith(INTERNAL_CONTEXT_MARKER);
}
