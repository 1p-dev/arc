import { redactSensitiveText } from "../logging/redact.js";
import { HEADLINE_MAX_CHARS, normalizeHeadline } from "../shared/headline.js";
import { hasJournalControlCharacter } from "./control-characters.js";

/**
 * The `headline` field of a journal write, and of a teammate send or start
 * (`agents/team-chat/runtime.ts`): one parse for both.
 */

type Refusal = { ok: false; field: string; message: string };
type Parsed<T> = { ok: true; value: T } | Refusal;

const refuse = (field: string, message: string): Refusal => ({ ok: false, field, message });

/** Tab, line feed, vertical tab, form feed, carriage return and NEL: folded to a space (`shared/headline.ts`). */
const FOLDED: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x85]);

/**
 * A headline is free text another agent or the operator reads, so it is held
 * as a note is: bounded before anything copies it, masked whole before it is
 * cut, and refused for a control character. Line breaks and tabs are folded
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
  const normalized = normalizeHeadline(redactSensitiveText(raw));
  return {
    ok: true,
    value: {
      headline: normalized.headline,
      warning: normalized.cut
        ? `The headline was longer than ${HEADLINE_MAX_CHARS} characters, so it was written cut to fit. Keep a headline to a few plain words.`
        : null,
    },
  };
}
