/**
 * The first sentence of a piece of prose, for one-line listings: a search
 * row's label, a hinted skill's row in the base prompt, an agent's roster
 * line. One reader, so the three never disagree about where a sentence ends.
 */

/** Abbreviations that end in a full stop mid-sentence. Without these, prose
 *  like "Handles U.S. tax filings" truncates to "Handles U.S." -- and profile
 *  strengths and skill descriptions routinely carry e.g. / i.e. / vs. / Dr. / Inc. */
const SENTENCE_SAFE_ABBREVIATIONS = new Set([
  "e.g",
  "i.e",
  "etc",
  "vs",
  "approx",
  "dr",
  "mr",
  "mrs",
  "ms",
  "st",
  "inc",
  "ltd",
  "co",
  "no",
  "fig",
  "al",
]);

/** True when the full stop at `index` closes a sentence rather than an
 *  abbreviation or an initial. */
function isSentenceBoundary(text: string, index: number): boolean {
  if (text[index] !== ".") {
    return true;
  } // "!" and "?" never abbreviate here
  const preceding = text.slice(0, index);
  const lastWord = (preceding.match(/[^\s]+$/)?.[0] ?? "").toLowerCase();
  // "U.S." / "A." -- a trailing single letter, optionally dotted.
  if (/(^|\.)[a-z]$/.test(lastWord)) {
    return false;
  }
  if (SENTENCE_SAFE_ABBREVIATIONS.has(lastWord.replace(/^\W+/, ""))) {
    return false;
  }
  return true;
}

/** The first sentence of `text`, whitespace collapsed; the whole text when it has one sentence. */
export function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const terminator = /[.!?](\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = terminator.exec(clean)) !== null) {
    if (isSentenceBoundary(clean, match.index)) {
      return clean.slice(0, match.index + 1);
    }
  }
  return clean;
}

/**
 * The first sentence, capped at `maxChars` with the ellipsis included, cut at
 * a word where one is near, so a caller can size a column or a prompt row
 * against it. A first sentence that fits comes back whole.
 */
export function firstSentenceWithin(text: string, maxChars: number): string {
  const sentence = firstSentence(text);
  if (sentence.length <= maxChars) {
    return sentence;
  }
  const budget = Math.max(1, maxChars - 3);
  const truncated = sentence.slice(0, budget);
  const lastSpace = truncated.lastIndexOf(" ");
  const cut = lastSpace > budget / 2 ? truncated.slice(0, lastSpace) : truncated;
  // Never split a surrogate pair: a lone high surrogate renders as a tofu box.
  const safe = /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
  return `${safe.trimEnd()}...`;
}
