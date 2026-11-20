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
 */

/** One space a search may ask, as its card describes it. */
export type FitCandidate = { sourceId: string; title: string; description: string };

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

/** The candidates' source ids, best fit first; equal fits keep their order (registry order). */
export function orderByFit(candidates: readonly FitCandidate[], scores: readonly number[]): string[] {
  return candidates
    .map((candidate, index) => ({ id: candidate.sourceId, score: scores[index] ?? 0, index }))
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.id);
}
