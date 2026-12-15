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

/** What the writer is told when ids, PR numbers, hashes, hosts or paths were stripped from the headline. */
function stripWarning(stripped: boolean, headline: string | null): string | null {
  if (!stripped) {
    return null;
  }
  return headline === null
    ? "The headline held only ids, PR numbers, hashes, hosts or paths, which were stripped, so no headline was written. Write what happened to the work in plain words."
    : "Ids, PR numbers, hashes, hosts or paths were stripped from the headline. Write what happened to the work in plain words.";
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

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)\]}>"']+/gi;
const SESSION_KEY_PATTERN = /\b(?:agent|chat|session):[a-z0-9_-]+(?:[:/][a-z0-9_.@-]+)+/gi;
const UUID_PATTERN =
  /\b(?:(?:[a-z][a-z0-9]*[-_]){1,3})?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const LOCALHOST_PORT_PATTERN = /\blocalhost:\d+\b/gi;
const HOST_PATTERN =
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.[a-z]{2,12}(?::\d+)?\b/gi;
const WINDOWS_PATH_PATTERN = /\b[a-z]:\\[^\s)\]}>"'`,;]+/gi;
const ROOTED_PATH_PATTERN =
  /(?<=^|[\s([{"'`,;:])(?:\.{1,2}|~)?\/[a-z0-9._-]+(?:\/[a-z0-9._@-]*)*(?:#\d+|:\d+(?::\d+)?)?/gi;
const MULTI_SEGMENT_PATH_PATTERN = /\b[a-z0-9._-]+(?:\/[a-z0-9._-]+){2,}\/?(?::\d+(?::\d+)?)?/gi;
const REPO_PR_PATTERN = /\b[a-z0-9._-]+\/[a-z0-9._-]+#\d+\b/gi;
const FILE_PATH_PATTERN = /\b[a-z0-9._-]+\/[a-z0-9._-]*\.[a-z0-9]{1,8}(?::\d+(?::\d+)?)?\b/gi;
const PR_NUMBER_PATTERN = /\bPR(?:\s*#?|\s*-)\d+\b/gi;
const HASH_NUMBER_PATTERN = /(?<![a-z0-9_])#\d+\b/gi;
const TASK_ID_PATTERN = /\b[TDA]-(?:[0-9a-f]{6,}|\d{3,})(?:-[a-z0-9]+)*\b/g;
const LABELED_HEX_PATTERN = /\b(?:sha|commit|rev|ref|id)[:=]([0-9a-f]{7,})\b/gi;
const PREFIXED_HEX_PATTERN = /(?<![a-z0-9_-])[a-z][a-z0-9_-]*[-_]([0-9a-f]{7,})(?::[a-z0-9_-]+)?\b/gi;
const BARE_HEX_PATTERN = /\b(?:0x)?[0-9a-f]{7,}\b/gi;

function isHexIdRun(value: string): boolean {
  if (value.startsWith("0x") || value.startsWith("0X")) {
    return true;
  }
  if (value.length >= 8) {
    return true;
  }
  return value.length === 7 && /[0-9]/.test(value) && /[a-f]/i.test(value);
}

/**
 * Strip ids, hashes, session keys, PR-style numbers and paths from a journal
 * headline so activity lists stay plain words without ever refusing the entry.
 */
export function stripHeadlineIds(raw: string): { text: string; stripped: boolean } {
  let stripped = false;
  let text = raw;

  const stripAll = (pattern: RegExp) => {
    text = text.replace(pattern, () => {
      stripped = true;
      return " ";
    });
  };

  stripAll(URL_PATTERN);
  stripAll(SESSION_KEY_PATTERN);
  stripAll(UUID_PATTERN);
  stripAll(IPV4_PATTERN);
  stripAll(LOCALHOST_PORT_PATTERN);
  stripAll(HOST_PATTERN);
  stripAll(WINDOWS_PATH_PATTERN);
  stripAll(ROOTED_PATH_PATTERN);
  text = text.replace(MULTI_SEGMENT_PATH_PATTERN, (match) => {
    if (!/[a-z]/i.test(match)) {
      return match;
    }
    stripped = true;
    return " ";
  });
  stripAll(REPO_PR_PATTERN);
  text = text.replace(FILE_PATH_PATTERN, (match) => {
    if (!/[a-z]/i.test(match)) {
      return match;
    }
    stripped = true;
    return " ";
  });
  stripAll(PR_NUMBER_PATTERN);
  stripAll(HASH_NUMBER_PATTERN);
  stripAll(TASK_ID_PATTERN);
  text = text.replace(LABELED_HEX_PATTERN, (match, hexTail: string) => {
    if (!isHexIdRun(hexTail)) {
      return match;
    }
    stripped = true;
    return " ";
  });
  text = text.replace(PREFIXED_HEX_PATTERN, (match, hexTail: string) => {
    if (!isHexIdRun(hexTail)) {
      return match;
    }
    stripped = true;
    return " ";
  });
  text = text.replace(BARE_HEX_PATTERN, (match) => {
    if (!isHexIdRun(match)) {
      return match;
    }
    stripped = true;
    return " ";
  });

  if (!stripped) {
    return { text: raw, stripped: false };
  }

  // Tidy empty brackets/backticks and dangling separators left by stripped tokens.
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(/\(\s*[,;:/\-–—|]*\s*\)/g, " ")
      .replace(/\[\s*[,;:/\-–—|]*\s*\]/g, " ")
      .replace(/`\s*[,;:/\-–—|]*\s*`/g, " ");
    if (next === text) {
      break;
    }
    text = next;
  }
  text = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+([,;:.!?])/g, "$1")
    .replace(/([,;:])(?:\s*\1)+/g, "$1")
    .replace(/^[\s,:;|\-–—/]+|[\s,:;|\-–—/]+$/g, "")
    .trim();

  if (!text || /^[\s\p{P}]*$/u.test(text)) {
    return { text: "", stripped: true };
  }
  return { text, stripped: true };
}

export type ParseHeadlineOptions = {
  /** Strip ids, hashes, session keys, PR-style numbers and paths with a warning instead of keeping them. */
  stripIds?: boolean;
};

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
  options: ParseHeadlineOptions = {},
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
  const masked = redactSensitiveText(raw);
  const cleaned = options.stripIds ? stripHeadlineIds(masked) : { text: masked, stripped: false };
  const normalized = normalizeHeadline(cleaned.text);
  const warnings = [stripWarning(cleaned.stripped, normalized.headline), cutWarning(normalized)].filter(
    (line): line is string => line !== null,
  );
  return {
    ok: true,
    value: {
      headline: normalized.headline,
      warning: warnings.length > 0 ? warnings.join(" ") : null,
    },
  };
}
