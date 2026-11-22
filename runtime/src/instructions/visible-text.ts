/**
 * A shared instruction file holds only text a person reading it sees (security
 * review of lane H item 6, M1). The operator approves an agent's edit by
 * reading the whole file on a card, and saves their own on a page; a character
 * that does not show would let an order ride past them into every prompt in
 * scope. Refused: control characters other than a tab and a new line, format
 * characters (Unicode category Cf: the tag characters U+E0001 and U+E0020 to
 * U+E007F that "ASCII smuggling" spells text in, bidi controls such as U+202E,
 * zero-width characters, the soft hyphen, a byte-order mark inside the text),
 * the rest of the tag block, the line and paragraph separators, and the
 * variation selectors, which show nothing themselves and can spell data
 * (U+FE00 to U+FE0E, the supplement U+E0100 to U+E01EF, the Mongolian ones;
 * U+FE0F, which asks an emoji to draw as an emoji, stays). Ordinary spaces,
 * tabs and new lines are text.
 *
 * A leaf, read by the card's change check (`canon/permission-requests-instructions.ts`)
 * and the instruction store's every write (`store.ts`).
 */

// The exceptions are a lookahead of alternatives, not a class: a variation selector inside a class reads as a
// combining sequence to the lint, and the rule is about each character on its own.
const HIDDEN = /(?!\t|\n|\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}\u{E0000}-\u{E007F}]/u;

/**
 * The storage form of an instruction file's text: LF line endings, and no
 * byte-order mark at the start, which an editor on Windows may add and which
 * would otherwise count as a hidden character.
 */
export function normalizeInstructionText(text: string): string {
  return text.replace(/\r\n?/gu, "\n").replace(/^\uFEFF/u, "");
}

export type HiddenCharacter = { codePoint: string; line: number; column: number };

/** The first character in `text` nobody reading it would see, with where it is, or null. */
export function firstHiddenCharacter(text: string): HiddenCharacter | null {
  const match = HIDDEN.exec(text);
  if (!match) {
    return null;
  }
  const before = text.slice(0, match.index);
  const lineStart = before.lastIndexOf("\n") + 1;
  return {
    codePoint: `U+${(match[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`,
    line: before.split("\n").length,
    // Counted in code points, as a person counts characters: a tag character is one, not a pair of halves.
    column: Array.from(before.slice(lineStart)).length + 1,
  };
}

/** Why a text with a hidden character is refused, as the end of "<file> was not written: <this>". */
export function describeHiddenCharacter(found: HiddenCharacter): string {
  return (
    `it holds a character that does not show when the file is read (${found.codePoint}, line ${found.line}, column ${found.column}). ` +
    "Remove it: an instruction file every agent in a scope loads holds only text that can be seen, with spaces, tabs and new lines"
  );
}
