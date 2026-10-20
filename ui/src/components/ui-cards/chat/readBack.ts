/**
 * How an answer is read back wherever it is shown: what a field is called and what a secret reads as. The answer row in
 * the chat (answerSummary.ts, the receipt) and the answered card's own fields (components/field.tsx, AnsweredField)
 * both read them here, so the two always name a field alike (operator, 2026-10-20: the answered card read each field
 * back under its whole label, help text and all). It sits beside the chat's mount so the eager chat page may load it;
 * the card chunk imports it from here. Pure: no React.
 */

/**
 * What a vault field reads as, wherever its answer is shown: never the value, its ticket or its vault reference, and
 * what happened to it rather than what it is (operator ruling, 2026-10-20: "Saved to vault", not "secret").
 */
export const SECRET_ANSWER = "Saved to vault";

/** The longest label a read-back shows; past it the label is cut at a word. */
const SHORT_LABEL_MAX_CHARS = 40;
/** A bracketed aside longer than this is help ("(from the Sample Banking control panel)"), not a unit ("(EUR)"). */
const ASIDE_MAX_CHARS = 12;

const ASIDE_RE = /\s*[(（[]([^)）\]]*)[)）\]]/gu;
/** Where a label's own words end and its help begins: a colon or semicolon, a spaced dash, or a full stop before more. */
const CUT_BEFORE_RE = /[:：;；]|\s[-–—]\s|。|\.(?=\s+\S)/u;
/** A question or an exclamation that more words follow: the label ends with it, its mark kept. */
const CUT_AFTER_RE = /[?？!！](?=\s*\S)/u;

/** The text cut at a word to at most `max` characters, an ellipsis last; a text that fits is returned whole. */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:、，]+$/u, "")}…`;
}

/**
 * A field's label as a read-back names it. The canon gives every input two texts (`a2ui-chat-catalogue.mjs`): `label`,
 * the question it asks, up to `maxFieldLabelChars` (400), and `description`, the help under it. A read-back shows the
 * label and never the description; and since agents still write help into the label ("Private key: open the .pem file
 * in a text editor and paste all of it"), it keeps the label's own words: up to its first colon, spaced dash or
 * sentence end, without a long bracketed aside, cut at a word past 40 characters. The marks are read in their
 * full-width forms too; nothing here reads a word of any language.
 */
export function shortFieldLabel(label: string): string {
  const flat = label.replace(/\s+/g, " ").trim();
  // A mark inside brackets ("(e.g. Acme)") never ends the label: the search runs over the text with its asides blanked.
  const blanked = flat.replace(ASIDE_RE, (aside) => "_".repeat(aside.length));
  let short = flat;
  const before = blanked.search(CUT_BEFORE_RE);
  if (before > 0) short = flat.slice(0, before);
  const after = blanked.slice(0, short.length).search(CUT_AFTER_RE);
  if (after > 0) short = flat.slice(0, after + 1);
  short = short.replace(ASIDE_RE, (aside, inner: string) => (inner.trim().length > ASIDE_MAX_CHARS ? "" : aside)).trim();
  return cutAtWord(short || flat, SHORT_LABEL_MAX_CHARS);
}
