// Withdrawn models -- the "remove list".
//
// When a provider retires a model id (it no longer resolves at all, e.g. OpenAI
// pulling GPT-5.3 Codex from the Codex/ChatGPT subscription), its provider file
// in `models/` gains a `removed` entry. The boot-time model-routing scan
// (`model-routing-check.ts`) strips any config or per-agent pin matching one of
// these from openclaw.json: the value is REMOVED, not replaced -- a stale scalar
// slot is deleted so the resolver falls back to the system default, and a
// fallback-array entry is dropped.
//
// This is deliberately distinct from curated-list staleness (a model that's
// merely superseded but still resolvable, which the scanner repoints to its
// successor). A withdrawn model has no working replacement on that provider,
// so the honest action is to drop the pin rather than substitute a different
// model the operator never chose.
//
// An entry names an id pattern and matches that provider's `<provider>/<id>`
// refs. With `anyProvider` it also matches a bare `<id>` and the same id under
// any provider, so both `openai-codex/gpt-5.3-codex` and `gpt-5.3-codex` match.
// Patterns are anchored at both ends when they are compiled, so a pattern for a
// base id doesn't also catch unrelated suffixed variants.

import { currentCatalogue } from "./catalogue-holder.js";

/**
 * Every removed pattern, compiled, in catalogue provider order. CAPTURED AT
 * IMPORT: a catalogue swapped in later does not change this array;
 * isRemovedModel answers from the catalogue in hand.
 */
export const REMOVED_MODEL_PATTERNS: readonly RegExp[] = currentCatalogue().providers.flatMap(
  (provider) => provider.removedPatterns,
);

/** True if `modelRef` (a `<provider>/<id>` ref or bare id) names a withdrawn model. */
export function isRemovedModel(modelRef: string): boolean {
  const ref = modelRef.trim();
  return currentCatalogue().providers.some((provider) => provider.removedPatterns.some((re) => re.test(ref)));
}
