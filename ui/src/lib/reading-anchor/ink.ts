/**
 * Matching what a reader sees to the Markdown it came from. A drawn block drops the markup (`**`, `[`, a link's
 * address, escapes) and folds whitespace, so the visible character a reader double-clicked is found in the source by
 * walking both, skipping whitespace on either side and source characters that are not drawn. Greedy: exact for plain
 * text and code, and off by a character or two only where markup happens to repeat the next visible character.
 */

const SPACE = /\s/;

/** The visible characters of a text, its whitespace dropped. */
export function inkOf(text: string): string {
  return text.replace(/\s+/g, "");
}

/** Where in `source` the visible character numbered `k` of `ink` is; the end of the source when k is past the last. */
export function sourceIndexOfInk(source: string, ink: string, k: number): number {
  let matched = 0;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (SPACE.test(char) || char !== ink[matched]) continue;
    if (matched === k) return i;
    matched += 1;
  }
  return source.length;
}

/** How many visible characters of `ink` come before `index` in `source`. */
export function inkBefore(source: string, ink: string, index: number): number {
  let matched = 0;
  for (let i = 0; i < Math.min(index, source.length) && matched < ink.length; i += 1) {
    if (!SPACE.test(source[i]) && source[i] === ink[matched]) matched += 1;
  }
  return matched;
}
