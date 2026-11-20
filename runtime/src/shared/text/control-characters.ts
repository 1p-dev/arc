/**
 * The characters a name or a path never holds because they change how text
 * reads rather than what it says: every control character (`\p{Cc}`: C0, DEL
 * and C1, where U+009B starts a terminal escape as ESC `[` does), every format
 * character (`\p{Cf}`: bidi overrides such as U+202E that draw a name
 * backwards, zero-width characters, the byte-order mark), and the line and
 * paragraph separators U+2028 and U+2029, which JavaScript and many renderers
 * read as line breaks. A memory space ref refuses them in a path
 * (`memory-space-ref-location.ts`), and the search read action refuses them
 * in a Fold path (`search/context-search-read.ts`).
 *
 * The cost is deliberate: a name that needs a joiner (U+200C in Persian, the
 * U+200D of an emoji sequence) holds a format character and is refused too.
 */

const CONTROL_OR_INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const EVERY_CONTROL_OR_INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** A control or format character, or a line or paragraph separator, anywhere in the text. */
export function hasControlOrInvisibleCharacter(text: string): boolean {
  return CONTROL_OR_INVISIBLE.test(text);
}

/** A character as `\u` escapes of its UTF-16 code units, as JSON writes them. */
function escaped(character: string): string {
  return Array.from({ length: character.length }, (_, index) => {
    return `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`;
  }).join("");
}

/**
 * The text as a quoted JSON string with every one of these characters written
 * as a `\u` escape, so a message can show what it was handed without passing
 * it on. `JSON.stringify` alone escapes the C0 controls but leaves DEL, the C1
 * controls, format characters and U+2028 and U+2029 as they are.
 */
export function quoteWithoutControlCharacters(text: string): string {
  return JSON.stringify(text).replace(EVERY_CONTROL_OR_INVISIBLE, escaped);
}
