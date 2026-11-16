// Does a reply hand the turn back to the operator by asking them something?
//
// The unattended-promise guard leaves such a reply alone: its correction says
// "this work will stop after this response ... before you can leave it
// unattended", and a reply that waits on the operator's answer leaves nothing
// unattended. Test arc 7 on the dev host (2026-11-11) read that correction in
// front of a main chat's staffing question, and a report that closed with
// "Want me to close its team properly, or leave it as it is?" had been given
// it the same day.
//
// What is read is where the reply ends, by its punctuation, not its words: the
// question marks of the scripts Player One is written in. A question followed
// by the options it offers, as a list, still ends the reply by asking; a
// heading that ends in a question mark does not ask anyone anything.

type ContentPart = { type?: string; text?: string };

// "?" for Latin, Cyrillic and most other scripts; the full-width, small and
// vertical forms for CJK (U+FF1F, U+FE56, U+FE16); the Arabic mark for Arabic,
// Persian and Urdu (U+061F); the Greek question mark (U+037E); Armenian
// (U+055E); Ethiopic (U+1367); and the reversed mark and interrobangs (U+2E2E,
// U+203D, U+2047 to U+2049). Greek is usually typed with the semicolon, which
// is not read as a question: the guard's own patterns are English, so a Greek
// reply never reaches a correction anyway.
const QUESTION_MARK = /[?\uFF1F\uFE56\uFE16\u061F\u037E\u055E\u1367\u2E2E\u203D\u2047-\u2049]/u;
// What may close a question after its mark, one character at a time: space,
// quotes and brackets (Latin, German, French and CJK), Markdown emphasis, an
// exclamation mark ("Really?!") and emoji with their joiner and variation
// selector. A set, not a character class: a joiner or a selector inside a
// class reads as part of the character before it.
const CLOSING_CHARS = new Set(
  Array.from("\"'\u2019\u201D\u201C\u00BB\u203A)]}*_~`!\uFF01\u300D\u300F\uFF09\u3011\u300B\u3009\u200D\uFE0F"),
);
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SPACE = /\s/u;
const closes = (char: string): boolean => SPACE.test(char) || CLOSING_CHARS.has(char) || PICTOGRAPH.test(char);
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/u;
// An indented line under a list item: the item's wrapped text.
const CONTINUATION = /^\s{2}/u;
const HEADING = /^\s*#{1,6}\s/u;

/**
 * Does this line ask: does its last mark, past closing quotes, brackets,
 * emphasis and emoji, end a question? Read a character at a time from the end,
 * so a long line costs one pass.
 */
function asks(line: string): boolean {
  if (HEADING.test(line)) {
    return false;
  }
  const chars = Array.from(line);
  // The interrobangs are pictographs too, so a question mark stops the walk.
  while (chars.length > 0 && !QUESTION_MARK.test(chars.at(-1) ?? "") && closes(chars.at(-1) ?? "")) {
    chars.pop();
  }
  return QUESTION_MARK.test(chars.at(-1) ?? "");
}

const inList = (line: string): boolean => LIST_ITEM.test(line) || CONTINUATION.test(line);

/** Does this text end by asking: its last line, or the line a closing list of options hangs from? */
export function endsByAsking(text: string): boolean {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const last = lines.at(-1);
  if (last === undefined) {
    return false;
  }
  if (asks(last)) {
    return true;
  }
  if (!inList(last)) {
    return false;
  }
  const lead = lines.findLast((line) => !inList(line));
  return lead !== undefined && asks(lead);
}

/** The text a message shows, its text parts in order; tool calls and thinking are not read. */
export function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter((part): part is ContentPart => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}
