/**
 * The text a team and its members carry, checked once where it comes in.
 * Pure: no store, no config. Everything past this module works on the
 * trimmed, checked values.
 *
 * Lengths are counted in characters (code points), so a name in any script
 * gets the same allowance. A name, role, title or summary is one line; a
 * description may hold line breaks and tabs. No field may hold any other
 * control character: none can be drawn, and a stray one breaks the chart.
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

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_ONE_LINE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_MULTI_LINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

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
        ? "The description holds a control character; only line breaks and tabs are allowed. Remove it and try again."
        : `The ${field} must be one line of text without control characters. Remove them and try again.`,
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
