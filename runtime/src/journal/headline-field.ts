import { redactSensitiveText } from "../logging/redact.js";
import { HEADLINE_MAX_CHARS, normalizeHeadline } from "../shared/headline.js";
import { hasControlOrInvisibleCharacter } from "../shared/text/control-characters.js";
import { hasJournalControlCharacter } from "./control-characters.js";
import type { JournalFieldRefusal, Parsed } from "./fields.js";

/**
 * The `headline` field of a journal write, and of a teammate send or start
 * (`agents/team-chat/runtime.ts`): one parse for both.
 */

// The result shapes are `fields.ts`'s, imported as types only: `fields.ts` imports this module, so a value import
// of its `refuse` would be a cycle, and the refusal built here is that shape.
const refuse = (field: string, message: string): JournalFieldRefusal => ({ ok: false, field, message });

/** Tab, line feed, vertical tab, form feed, carriage return and NEL: folded to a space (`shared/headline.ts`). */
const FOLDED: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x85]);

/**
 * The text with the folded whitespace as a space, as it is stored, for the
 * checks that would refuse it: taking it out instead would let a tab join a
 * flag to tag characters for the check that end up apart once folded.
 */
function withFoldedAsSpace(text: string): string {
  return Array.from(text, (character) => (FOLDED.has(character.codePointAt(0)!) ? " " : character)).join("");
}

/** What the writer is told when the headline did not fit: cut, or nothing left of it. */
function cutWarning(normalized: { headline: string | null; cut: boolean }): string | null {
  if (!normalized.cut) {
    return null;
  }
  return normalized.headline === null
    ? `The headline's first character alone is longer than ${HEADLINE_MAX_CHARS} characters, so no headline was written. Keep a headline to a few plain words.`
    : `The headline was longer than ${HEADLINE_MAX_CHARS} characters, so it was written cut to fit. Keep a headline to a few plain words.`;
}

/**
 * A headline is free text another agent or the operator reads, so it is held
 * as a note is: bounded before anything copies it, masked whole before it is
 * cut, and refused for a control character or one that draws differently
 * from what it says (a bidi override, a zero-width or tag character:
 * `shared/text/control-characters.ts`). Line breaks and tabs are folded
 * to spaces rather than refused (`shared/headline.ts`), and past its limit it
 * is cut, as a note is, with the writer told.
 */
export function parseHeadlineField(
  raw: unknown,
  maxInputChars: number,
): Parsed<{ headline: string | null; warning: string | null }> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: { headline: null, warning: null } };
  }
  if (typeof raw !== "string") {
    return refuse("headline", "headline must be a string.");
  }
  if (raw.length > maxInputChars) {
    return refuse("headline", `headline is longer than ${maxInputChars} characters: a headline is a few words.`);
  }
  // Checked on the whole of it, before the cut, so one past the limit is refused too; whitespace is folded, not refused.
  if (hasJournalControlCharacter(raw, FOLDED)) {
    return refuse("headline", "headline contains a control character.");
  }
  if (hasControlOrInvisibleCharacter(withFoldedAsSpace(raw))) {
    return refuse("headline", "headline contains an invisible or bidi control character.");
  }
  const normalized = normalizeHeadline(redactSensitiveText(raw));
  return {
    ok: true,
    value: {
      headline: normalized.headline,
      warning: cutWarning(normalized),
    },
  };
}
