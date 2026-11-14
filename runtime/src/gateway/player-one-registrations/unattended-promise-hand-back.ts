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
// by the options it offers, as a list, still ends the reply by asking.

type ContentPart = { type?: string; text?: string };

// "?" for Latin, Cyrillic and most other scripts; the full-width, small and
// vertical forms for CJK (U+FF1F, U+FE56, U+FE16); the Arabic mark for Arabic,
// Persian and Urdu (U+061F); the Greek question mark (U+037E, not the
// semicolon it looks like); Armenian (U+055E); Ethiopic (U+1367); and the
// reversed mark and interrobangs (U+2E2E, U+203D, U+2047 to U+2049).
const QUESTION_MARK = /[?？﹖︖؟;՞፧⸮‽⁇-⁉]$/u;
// What may close a question after its mark: quotes, brackets and Markdown.
const CLOSING_MARKS = /[\s"'’”»›)\]}*_~`]+$/u;
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+/u;

function endsWithQuestionMark(line: string): boolean {
  return QUESTION_MARK.test(line.replace(CLOSING_MARKS, ""));
}

/** Does this text end by asking: its last line, or the line a closing list of options hangs from? */
export function endsByAsking(text: string): boolean {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const last = lines.at(-1);
  if (last === undefined) {
    return false;
  }
  if (endsWithQuestionMark(last)) {
    return true;
  }
  if (!LIST_ITEM.test(last)) {
    return false;
  }
  const lead = lines.findLast((line) => !LIST_ITEM.test(line));
  return lead !== undefined && endsWithQuestionMark(lead);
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
