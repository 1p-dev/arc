// ---------------------------------------------------------------------------
// Fuzzy search utility -- tokenised, stemmed, typo-tolerant matching
// ---------------------------------------------------------------------------

/**
 * Lightweight English suffix stemmer. Strips common suffixes to normalise
 * words for comparison (e.g. "running" → "run", "researchers" → "research").
 * Not perfect, but good enough for UI filtering without a 50 kB library.
 */
function stem(word: string): string {
  if (word.length <= 3) return word;

  // Order matters -- longest suffixes first
  const suffixes = [
    // -isation / -ization
    ["isation", 7],
    ["ization", 7],
    // -ing (running → runn → run via double-consonant trim)
    ["ying", 4, "y"],   // studying → stud+y
    ["ing", 3],
    // -tion / -sion
    ["ation", 5, "ate"],
    ["tion", 4],
    ["sion", 4],
    // -ment
    ["ment", 4],
    // -ness
    ["ness", 4],
    // -able / -ible
    ["able", 4],
    ["ible", 4],
    // -ful / -less
    ["ful", 3],
    ["less", 4],
    // -ly
    ["ally", 4, "al"],
    ["ily", 3, "y"],
    ["ly", 2],
    // -er / -or / -ed / -es / -s
    ["ier", 3, "y"],
    ["er", 2],
    ["or", 2],
    ["ied", 3, "y"],
    ["ed", 2],
    ["ies", 3, "y"],
    ["es", 2],
    ["s", 1],
  ] as const;

  for (const [suffix, len, replacement] of suffixes) {
    if (word.endsWith(suffix) && word.length - len >= 2) {
      const base = word.slice(0, word.length - len) + (replacement ?? "");
      // Trim trailing doubled consonant (e.g. "runn" → "run")
      if (base.length >= 3 && base[base.length - 1] === base[base.length - 2] && !/[aeiou]/.test(base[base.length - 1])) {
        return base.slice(0, -1);
      }
      return base;
    }
  }
  return word;
}

/**
 * Edit distance between two strings, bounded by `max`, counting a swap of two
 * neighbouring letters as one edit ("vioce" is one typo from "voice"), as
 * people mistype (optimal string alignment). Returns the distance or `max + 1`
 * once it cannot come in under the threshold (early exit).
 */
function editDistance(a: string, b: string, max: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;

  // Three rows: a swap reaches back two letters.
  let before: number[] = [];
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  let prevMin = 0;
  for (let i = 1; i <= la; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, before[j - 2] + 1);
      }
      row.push(val);
      if (val < rowMin) rowMin = val;
    }
    // A later cell grows from this row, or from the one before it by a swap (+1).
    if (rowMin > max && prevMin >= max) return max + 1;
    before = prev;
    prev = row;
    prevMin = rowMin;
  }
  return prev[lb];
}

/**
 * Check whether a single query token matches anywhere inside `text`.
 * Uses three strategies in order:
 *   1. Substring match (the stemmed token appears in text)
 *   2. Prefix match on any word in text
 *   3. Fuzzy match (edit distance ≤ threshold) against each word in text
 */
function tokenMatchesText(token: string, stemmedToken: string, textWords: string[], textLower: string, typos: boolean): boolean {
  // 1. Substring includes -- fast path
  if (textLower.includes(token) || textLower.includes(stemmedToken)) return true;

  // 2. Prefix match on individual words (handles partial typing)
  if (token.length >= 2) {
    for (const w of textWords) {
      if (w.startsWith(token) || w.startsWith(stemmedToken)) return true;
    }
  }

  // 3. Fuzzy match per word (typo tolerance)
  // Threshold: 1 edit for tokens 3-5 chars, 2 for 6+ chars
  if (typos && token.length >= 3) {
    const maxDist = token.length >= 6 ? 2 : 1;
    for (const w of textWords) {
      // Compare both raw and stemmed forms
      const ws = stem(w);
      if (editDistance(stemmedToken, ws, maxDist) <= maxDist) return true;
      if (editDistance(token, w, maxDist) <= maxDist) return true;
    }
  }

  return false;
}

/** Tokenise and lowercase a query string. */
function tokenise(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s\-_/.,;:!?]+/)
    .filter((t) => t.length > 0);
}

/** Split text into lowercase words (cached per call via the fields array). */
function textToWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s\-_/.,;:!?]+/)
    .filter((w) => w.length > 0);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface FuzzyMatchOptions {
  /**
   * Forgive small typos (edit distance against each word). On by default; a
   * caller that ranks words as typed above typo matches asks twice, first with
   * this off.
   */
  typos?: boolean;
}

/**
 * Test whether `query` fuzzy-matches against one or more `fields`.
 * All query tokens must match at least one field (AND across tokens, OR across fields).
 *
 * @example
 *   fuzzyMatch("run test", ["Running tests", "CI pipeline"])  // true
 *   fuzzyMatch("rsearch", ["researcher agent"])                // true (typo-tolerant)
 *   fuzzyMatch("deploy prod", ["staging deployment"])          // false ("prod" unmatched)
 */
export function fuzzyMatch(query: string, fields: readonly string[], options: FuzzyMatchOptions = {}): boolean {
  const typos = options.typos ?? true;
  if (!query) return true;

  const tokens = tokenise(query);
  if (tokens.length === 0) return true;

  // Pre-compute stemmed tokens
  const stemmed = tokens.map(stem);

  // Pre-compute word lists and lowered strings for each field
  const fieldData = fields.map((f) => {
    const lower = f.toLowerCase();
    return { lower, words: textToWords(f) };
  });

  // Every token must match at least one field
  for (let i = 0; i < tokens.length; i++) {
    let matched = false;
    for (const { lower, words } of fieldData) {
      if (tokenMatchesText(tokens[i], stemmed[i], words, lower, typos)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}
