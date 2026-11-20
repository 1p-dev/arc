/**
 * Which memory spaces a search with no named source asks first (Frank,
 * 2026-11-20): the ones whose descriptions fit the query best, within the
 * Fold fan-out cap, never the first spaces by slug. Measured on mai the same
 * day: by slug order, 8 of about 70 spaces were searched, nothing relevant was
 * found, and noise scored in the same band as real hits.
 *
 * Pure: the scores come in. By meaning when the instance's embedding model
 * answers (`space-fit.runtime.ts`), else by the words query and description
 * share, counted on Unicode letters and digits so it holds in every script
 * that separates words, and by character trigrams for those that do not.
 *
 * Fits are compared a tenth at a time, and within the same tenth the
 * instance's own spaces come first (Frank, 2026-11-20), so a connected space
 * whose description is padded with common words cannot push the instance's
 * own out of the fan-out by scoring a little higher on them.
 */

/** One space a search may ask, as its card describes it. */
export type FitCandidate = {
  sourceId: string;
  title: string;
  description: string;
  /** One of the instance's own spaces, which ranks above a connected space of equal fit. */
  own?: boolean;
};

/** How finely fits are told apart: two fits in the same tenth are equal. */
export const FIT_BANDS = 10;

function bandOf(score: number): number {
  // The small lift keeps a fit of exactly 0.3 in the 0.3 band despite floating point.
  return Math.floor(score * FIT_BANDS + 1e-9);
}

/** What a candidate is matched on: its title and what it holds. */
export function fitText(candidate: FitCandidate): string {
  return `${candidate.title}. ${candidate.description}`.trim();
}

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** The terms of a text: its words, and for a word of four or more characters its trigrams. */
function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of words(text)) {
    if (word.length > 1) {
      out.add(word);
    }
    // Code points, not UTF-16 units, so a letter outside the BMP is one character; a word has no emoji to split.
    const chars = Array.from(word);
    for (let i = 0; i + 3 <= chars.length && chars.length >= 4; i++) {
      out.add(`~${chars.slice(i, i + 3).join("")}`);
    }
  }
  return out;
}

/**
 * Each candidate's lexical fit to the query, 0 to 1: the share of the query's
 * terms its text holds, words counting double, so a space that names the
 * subject outranks one that shares a few letters with it.
 */
export function lexicalFit(query: string, candidates: readonly FitCandidate[]): number[] {
  const asked = terms(query);
  if (asked.size === 0) {
    return candidates.map(() => 0);
  }
  const weight = (term: string) => (term.startsWith("~") ? 1 : 2);
  const total = [...asked].reduce((sum, term) => sum + weight(term), 0);
  return candidates.map((candidate) => {
    const held = terms(fitText(candidate));
    let shared = 0;
    for (const term of asked) {
      if (held.has(term)) {
        shared += weight(term);
      }
    }
    return shared / total;
  });
}

/**
 * The candidates' source ids, best fit first: by band, then the instance's own
 * before connected ones, then by the exact fit, then in registry order.
 */
export function orderByFit(candidates: readonly FitCandidate[], scores: readonly number[]): string[] {
  return candidates
    .map((candidate, index) => {
      const score = scores[index] ?? 0;
      return { id: candidate.sourceId, score, band: bandOf(score), own: candidate.own === true ? 1 : 0, index };
    })
    .toSorted(
      (left, right) =>
        right.band - left.band || right.own - left.own || right.score - left.score || left.index - right.index,
    )
    .map((entry) => entry.id);
}
