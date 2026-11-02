/**
 * Narrowing a page's candidates before a model sees them: the exact-label
 * match that needs no model at all, and the shortlist that cuts a large page
 * (Wikipedia gives two to three thousand elements) to what a judgement model
 * takes in one question. Pure.
 */

import type { LocateCandidate } from "./candidates.js";

/** Options a model sees per question: Jev takes 255 and one is "none". */
export const LOCATE_MAX_OPTIONS = 254;

/**
 * Page chrome (search, sign-in, menus) comes first in a page and is kept
 * whatever the phrase says, which is what lets an English phrase still reach
 * German Wikipedia's "Anmelden" (benchmark, 2026-11-02).
 */
export const PAGE_TOP_KEPT = 48;

const CJK = /[぀-ヿ㐀-鿿가-힯]/u;

/** Words as five-letter stems, and CJK runs as character pairs (no spaces to split on). */
function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (CJK.test(word)) {
      for (let i = 0; i < word.length - 1; i++) {
        out.add(word.slice(i, i + 2));
      }
      if (word.length === 1) {
        out.add(word);
      }
    } else if (word.length > 1) {
      out.add(word.length > 5 ? word.slice(0, 5) : word);
    }
  }
  return out;
}

/** `hits` counts the phrase's words the candidate shares, whatever their weight. */
type Scored = { candidate: LocateCandidate; score: number; hits: number };

/**
 * Candidates scored by word overlap with the phrase, best first, ties in page
 * order. Words are weighted by rarity across the page, so "the" or "in" counts
 * for almost nothing, and a match in the label counts double. Plain overlap
 * kept the wrong 254 of Wikipedia's elements twice in the benchmark.
 */
function byPhrase(candidates: readonly LocateCandidate[], phrase: string): Scored[] {
  const want = tokens(phrase);
  const docs = candidates.map((candidate) => ({
    candidate,
    label: tokens(candidate.label),
    rest: tokens(`${candidate.near} ${candidate.section} ${candidate.after}`),
  }));
  const seenIn = new Map<string, number>();
  for (const doc of docs) {
    for (const token of want) {
      if (doc.label.has(token) || doc.rest.has(token)) {
        seenIn.set(token, (seenIn.get(token) ?? 0) + 1);
      }
    }
  }
  const weight = (token: string): number => Math.log(candidates.length / (seenIn.get(token) ?? candidates.length));
  return docs
    .map((doc) => {
      let score = 0;
      let hits = 0;
      for (const token of want) {
        const inLabel = doc.label.has(token);
        if (inLabel || doc.rest.has(token)) {
          hits += inLabel ? 2 : 1;
          score += (inLabel ? 2 : 1) * weight(token);
        }
      }
      return { candidate: doc.candidate, score, hits };
    })
    .toSorted((a, b) => b.score - a.score || b.hits - a.hits || a.candidate.order - b.candidate.order);
}

/** At most `limit` candidates, in page order: the first PAGE_TOP_KEPT, then the best by phrase. */
export function shortlist(
  candidates: readonly LocateCandidate[],
  phrase: string,
  limit: number = LOCATE_MAX_OPTIONS,
): LocateCandidate[] {
  if (candidates.length <= limit) {
    return [...candidates];
  }
  const top = new Set(candidates.slice(0, Math.min(PAGE_TOP_KEPT, limit)));
  const rest = byPhrase(
    candidates.filter((candidate) => !top.has(candidate)),
    phrase,
  );
  return [...top, ...rest.slice(0, limit - top.size).map((entry) => entry.candidate)].toSorted(
    (a, b) => a.order - b.order,
  );
}

/**
 * The `count` candidates that share a word with the phrase, best first, for a
 * reply that names the closest. A word every element shares weighs nothing in
 * the ranking but still counts as shared: "continue" on a page whose only
 * buttons both say Continue must name both.
 */
export function closest(candidates: readonly LocateCandidate[], phrase: string, count: number): LocateCandidate[] {
  return byPhrase(candidates, phrase)
    .filter((entry) => entry.hits > 0)
    .slice(0, count)
    .map((entry) => entry.candidate);
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** The one candidate whose label is the phrase, folded; none when no label or several match. */
export function exactMatch(candidates: readonly LocateCandidate[], phrase: string): LocateCandidate | null {
  const wanted = fold(phrase);
  const hits = candidates.filter((candidate) => fold(candidate.label) === wanted);
  return hits.length === 1 ? hits[0] : null;
}
