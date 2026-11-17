/**
 * The text a team and its members carry, checked once where it comes in.
 * Pure: no store, no config. Everything past this module works on the
 * trimmed, checked values.
 *
 * Lengths are counted in characters (code points), so a name in any script
 * gets the same allowance. A name, role, title or summary is one line; a
 * description may hold line breaks and tabs. No field may hold any other
 * control character (C0, DEL, C1, which holds U+0085), the Unicode line and
 * paragraph separators (U+2028, U+2029), or a bidi embedding, override or
 * isolate (U+202A to U+202E, U+2066 to U+2069): none can be drawn, a stray
 * one breaks the chart, and a bidi control makes an agent's text read in an
 * order other than the one it is stored in.
 */

import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { TEAM_LIMITS, teamRefusal, type TeamRefusal } from "./types.js";

export type TeamTextField = "name" | "summary" | "description" | "role" | "title";

const LIMIT_OF: Readonly<Record<TeamTextField, number>> = {
  name: TEAM_LIMITS.name,
  summary: TEAM_LIMITS.summary,
  description: TEAM_LIMITS.description,
  role: TEAM_LIMITS.role,
  title: TEAM_LIMITS.title,
};

/**
 * What no field may hold: C0 but the tab, LF and CR; DEL and C1 (U+0085
 * among them); the line and paragraph separators; the bidi embeddings,
 * overrides and isolates. Escapes, so the source shows each range.
 */
const NEVER_IN_TEXT = String.raw`\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069`;
/** A description may hold a tab and line breaks. */
const CONTROL_MULTI_LINE = new RegExp(`[${NEVER_IN_TEXT}]`);
/** A name, role, title or summary is one line, without a tab. */
const CONTROL_ONE_LINE = new RegExp(`[${NEVER_IN_TEXT}\\t\\n\\r]`);
/** Every character a one-line field may not hold, to replace in text echoed back. */
const CONTROL_ONE_LINE_ALL = new RegExp(`[${NEVER_IN_TEXT}\\t\\n\\r]`, "g");

/**
 * A caller's own text, safe to echo in an error and the log line that carries
 * it: at most `max` characters, and every character a one-line field may not
 * hold replaced with `?`.
 */
export function echoTeamText(raw: string, max: number): string {
  return Array.from(raw.slice(0, max * 2))
    .slice(0, max)
    .join("")
    .replace(CONTROL_ONE_LINE_ALL, "?");
}

export type TextCheck = { ok: true; value: string } | TeamRefusal;

/**
 * One field's value, trimmed, or the refusal naming the field. A name must not
 * be empty; every other field may be.
 */
export function checkTeamText(field: TeamTextField, raw: string): TextCheck {
  const value = raw.trim();
  const limit = LIMIT_OF[field];
  if (field === "name" && value.length === 0) {
    return teamRefusal("team_text_invalid", "A team needs a name.", field);
  }
  // Code points, deliberately: the limit is a count of characters a person
  // typed, the same in every script, and nothing here splits the text.
  if (Array.from(value).length > limit) {
    return teamRefusal(
      "team_text_invalid",
      `The ${field} is too long: it can be at most ${limit} characters. Shorten it and try again.`,
      field,
    );
  }
  const control = field === "description" ? CONTROL_MULTI_LINE : CONTROL_ONE_LINE;
  if (control.test(value)) {
    return teamRefusal(
      "team_text_invalid",
      field === "description"
        ? "The description holds a control or text-direction character; only line breaks and tabs are allowed. Remove it and try again."
        : `The ${field} must be one line of text without control or text-direction characters. Remove them and try again.`,
      field,
    );
  }
  return { ok: true, value };
}

/**
 * Check every field present in `input`, in a fixed order, and return the
 * checked values or the first refusal. Absent fields stay absent.
 */
export function checkTeamTexts<F extends TeamTextField>(
  input: Partial<Record<F, string | undefined>>,
  fields: readonly F[],
): { ok: true; values: Partial<Record<F, string>> } | TeamRefusal {
  const values: Partial<Record<F, string>> = {};
  for (const field of fields) {
    const raw = input[field];
    if (raw === undefined) {
      continue;
    }
    const checked = checkTeamText(field, raw);
    if (!checked.ok) {
      return checked;
    }
    values[field] = checked.value;
  }
  return { ok: true, values };
}

/**
 * The key a member's row is kept under: the agent id as session keys and
 * turns carry it, lower-cased, as `agent_profiles` keys it. Null for anything
 * that is not an agent id at all (empty, a path, a name with spaces), which
 * the caller refuses as not registered; nothing is collapsed into a
 * different id.
 */
export function teamAgentKey(raw: string): string | null {
  const trimmed = raw.trim();
  return isValidAgentId(trimmed) ? normalizeAgentId(trimmed) : null;
}
