// Whether the compactor may skip checking its own source size.
//
// The compactor normally sends the whole prefix in one request and lets the
// provider decide, because a compactor request sheds the base prompt, tools and
// skills -- content that just overflowed an agent turn fits with room to spare.
// An estimate there can only be wrongly pessimistic, and on 2026-08-05 it was:
// 228,437 estimated against a 187,667 budget refused a job the model would have
// done, in 76ms, forever.
//
// Two things can invalidate that reasoning, and BOTH are hardcoded catalogue
// facts rather than measurements: the thread may have been measured on a
// different tokeniser family, or the compactor's window may be smaller than the
// one the thread grew in. Deciding therefore involves no estimation at all --
// it is two lookups and two comparisons.
//
// Design: private-repo/1p/plans/compaction/sections/05-the-compactor.md.

import { curatedContextWindow, sharesTokenizerFamily } from "../catalog/curated-models.js";

export type CompactorSourceTrust =
  | { trusted: true; reason: "same_family_and_window" | "no_previous_model" }
  | { trusted: false; reason: "tokenizer_family_changed" | "smaller_context_window" };

/**
 * Decide whether the earlier fit still proves anything.
 *
 * An unknown previous model resolves to TRUSTED, deliberately. The alternative
 * degrades every compaction on a session that predates measurement provenance,
 * for a guess we cannot make well; trusting costs at most one round trip
 * through the compactor's own halving, which is the cheap direction. Nothing
 * here can strand a thread -- the worst outcome is an extra attempt.
 */
export function resolveCompactorSourceTrust(params: {
  /** The model the thread was last measured on, if provenance recorded one. */
  previous?: { provider: string; id: string };
  /** The model the compactor is about to call. */
  compactor: { provider: string; id: string };
}): CompactorSourceTrust {
  const previous = params.previous;
  if (!previous?.provider || !previous.id) {
    return { trusted: true, reason: "no_previous_model" };
  }

  if (!sharesTokenizerFamily(previous, params.compactor)) {
    return { trusted: false, reason: "tokenizer_family_changed" };
  }

  const previousWindow = curatedContextWindow(previous.provider, previous.id);
  const compactorWindow = curatedContextWindow(params.compactor.provider, params.compactor.id);
  // Missing either row means we hold no fact to compare, so there is nothing to
  // invalidate the same-family reading. Same reasoning as an absent previous
  // model: never invent the comparison.
  if (previousWindow !== undefined && compactorWindow !== undefined) {
    if (compactorWindow < previousWindow) {
      return { trusted: false, reason: "smaller_context_window" };
    }
  }

  return { trusted: true, reason: "same_family_and_window" };
}
