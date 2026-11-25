/**
 * The characters a name or a path never holds because they change how text
 * reads rather than what it says, and have no use in a name:
 *
 * - every control character (`\p{Cc}`: C0, DEL and C1, where U+009B starts a
 *   terminal escape as ESC `[` does);
 * - the bidi embeddings, overrides and isolates (U+202A to U+202E, U+2066 to
 *   U+2069), which draw a name in an order it is not stored in (U+202E turns
 *   `invoice‮fdp.exe` into "invoiceexe.pdf");
 * - the line and paragraph separators U+2028 and U+2029, which JavaScript and
 *   many renderers read as line breaks;
 * - characters that draw as nothing and join nothing: the zero-width space
 *   U+200B, the word joiner U+2060, the invisible math operators U+2061 to
 *   U+2064, the deprecated format controls U+206A to U+206F, the byte-order
 *   mark U+FEFF and the interlinear annotation marks U+FFF9 to U+FFFB;
 * - tag characters (U+E0000 to U+E007F), which spell invisible ASCII after
 *   any visible text, except in the three flags that use them and are
 *   recommended for general use (UTS #51): England, Scotland and Wales
 *   (U+1F3F4, `gbeng`, `gbsct` or `gbwls` in tag letters, then the cancel
 *   tag). Any other code behind a black flag is hidden text a model reads,
 *   up to seven letters per flag, so it counts as hidden too.
 *
 * Other format characters (`\p{Cf}`) are real parts of names and stay: the
 * zero-width non-joiner U+200C (Persian and other scripts), the zero-width
 * joiner U+200D (emoji sequences, Indic conjuncts), the soft hyphen U+00AD,
 * the directional marks U+200E, U+200F and U+061C, and the prepended marks of
 * Arabic, Syriac and Kaithi numbers.
 *
 * The memory space ref refuses these in a path
 * (`canon/memory-space-ref-location.ts`), the search read action in a Fold
 * path (`search/context-search-read.ts`), and span hydration in a path it
 * would read (`search/hydrate/span.ts`, `span-guard.ts`).
 */

// The three recommended subdivision flags: the black flag, the code in tag
// letters, then the cancel tag. Nothing else behind a black flag is kept.
const BLACK_FLAG = "\u{1F3F4}";
const RECOMMENDED_FLAG_CODES = ["gbeng", "gbsct", "gbwls"] as const;
const asTagLetters = (code: string): string =>
  Array.from(code, (letter) => `\\u{${(0xe0000 + letter.codePointAt(0)!).toString(16)}}`).join("");
const FLAG_TAG_SEQUENCE = String.raw`\u{1F3F4}(?:${RECOMMENDED_FLAG_CODES.map(asTagLetters).join("|")})\u{E007F}`;
const HIDDEN_CHARACTER = String.raw`[\p{Cc}\u200B\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]`;
// A flag is matched first, as a whole, so its tag characters are never
// matched one by one. A match that starts with the black flag is a flag (the
// black flag is not hidden); any other match is a hidden character.
const FLAG_OR_HIDDEN_CHARACTER = new RegExp(`${FLAG_TAG_SEQUENCE}|${HIDDEN_CHARACTER}`, "gu");

function isFlag(match: string): boolean {
  return match.startsWith(BLACK_FLAG);
}

/** A character from the set above anywhere in the text. */
export function hasControlOrInvisibleCharacter(text: string): boolean {
  for (const [match] of text.matchAll(FLAG_OR_HIDDEN_CHARACTER)) {
    if (!isFlag(match)) {
      return true;
    }
  }
  return false;
}

/** A character as `\u` escapes of its UTF-16 code units, as JSON writes them. */
function escaped(character: string): string {
  return Array.from({ length: character.length }, (_, index) => {
    return `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`;
  }).join("");
}

/**
 * The text as a quoted JSON string with every character from the set above
 * written as a `\u` escape, so a message can show what it was handed without
 * passing it on. `JSON.stringify` alone escapes the C0 controls but leaves
 * DEL, the C1 controls, the bidi controls and U+2028 and U+2029 as they are.
 */
export function quoteWithoutControlCharacters(text: string): string {
  return JSON.stringify(text).replace(FLAG_OR_HIDDEN_CHARACTER, (match: string) => {
    return isFlag(match) ? match : escaped(match);
  });
}

/**
 * The text with every character that hides or reorders text taken out (flags
 * kept), for words another system wrote that are shown as this instance's own,
 * such as a remote memory space's title and description.
 */
export function withoutControlOrInvisibleCharacters(text: string): string {
  return text.replace(FLAG_OR_HIDDEN_CHARACTER, (match: string) => (isFlag(match) ? match : ""));
}
