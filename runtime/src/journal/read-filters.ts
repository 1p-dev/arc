import { ARC_ROLES } from "../sessions/session-role.js";
import { decodeJournalCursor } from "./cursor.js";
import {
  hasJournalControlCharacter,
  JOURNAL_KINDS,
  JOURNAL_LIMITS,
  JOURNAL_SCALES,
  JOURNAL_SCOPES,
  JOURNAL_STATUSES,
  JOURNAL_URGENCIES,
  type JournalFieldRefusal,
  type JournalReadFilters,
  type JournalScope,
  type JournalStatus,
  type Parsed,
} from "./fields.js";

/**
 * A journal read's filters, parsed once where the read arrives (the tool or
 * `journal.query`). Every filter is optional; the scope defaults to the
 * caller's own branch when there is a caller (its tree when it names a team),
 * the project to the caller's own (`service.ts` resolves it), and the limit to
 * twenty. A read leaves out the runtime's own task rows and the entries a later
 * one of their task superseded unless it asks for them (`runtime`, `history`).
 */

const refuse = (field: string, message: string): JournalFieldRefusal => ({ ok: false, field, message });

function text(raw: unknown, field: string, max: number): Parsed<string | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return refuse(field, `${field} must be a string.`);
  }
  const value = raw.trim();
  if (!value) {
    return { ok: true, value: null };
  }
  if (value.length > max) {
    return refuse(field, `${field} is longer than ${max} characters.`);
  }
  return hasJournalControlCharacter(value)
    ? refuse(field, `${field} contains a control character.`)
    : { ok: true, value };
}

/** An instant as an ISO 8601 string or as milliseconds since the epoch. */
function instant(raw: unknown, field: string): Parsed<number | null> {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: null };
  }
  const ms = typeof raw === "number" ? raw : typeof raw === "string" && raw.length <= 64 ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) && ms >= 0
    ? { ok: true, value: Math.trunc(ms) }
    : refuse(field, `${field} is not a time: give an ISO 8601 timestamp such as 2026-11-10T09:30:00Z.`);
}

function wholeNumber(raw: unknown, field: string, min: number, max: number): Parsed<number | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  return typeof raw === "number" && Number.isInteger(raw) && raw >= min && raw <= max
    ? { ok: true, value: raw }
    : refuse(field, `${field} must be a whole number from ${min} to ${max}.`);
}

/** A yes or no; absent is no. */
function flag(raw: unknown, field: string): Parsed<boolean> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: false };
  }
  return typeof raw === "boolean" ? { ok: true, value: raw } : refuse(field, `${field} must be true or false.`);
}

function oneOf<T extends string>(raw: unknown, field: string, values: readonly T[]): Parsed<T | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  return typeof raw === "string" && (values as readonly string[]).includes(raw)
    ? { ok: true, value: raw as T }
    : refuse(field, `${field} must be one of ${values.join(", ")}.`);
}

function timeWindow(
  raw: Record<string, unknown>,
  nowMs: number,
): Parsed<{ sinceMs: number | null; untilMs: number | null }> {
  const since = instant(raw.since, "since");
  if (!since.ok) {
    return since;
  }
  const within = wholeNumber(raw.withinMinutes, "withinMinutes", 1, JOURNAL_LIMITS.withinMinutesMax);
  if (!within.ok) {
    return within;
  }
  if (since.value !== null && within.value !== null) {
    return refuse("withinMinutes", "give since or withinMinutes, not both.");
  }
  const until = instant(raw.until, "until");
  if (!until.ok) {
    return until;
  }
  const sinceMs = within.value !== null ? nowMs - within.value * 60_000 : since.value;
  if (sinceMs !== null && until.value !== null && until.value < sinceMs) {
    return refuse("until", "until is before since.");
  }
  return { ok: true, value: { sinceMs, untilMs: until.value } };
}

/**
 * Parse a read. `defaultScope` is what a read gets when it names none: the
 * caller's branch for a session, everything for a reader that is not one.
 */
export function parseJournalRead(
  raw: Record<string, unknown>,
  opts: { nowMs: number; defaultScope: JournalScope },
): Parsed<JournalReadFilters> {
  const scope = oneOf(raw.scope, "scope", JOURNAL_SCOPES);
  if (!scope.ok) {
    return scope;
  }
  const status = oneOf<JournalStatus>(raw.status, "status", JOURNAL_STATUSES);
  if (!status.ok) {
    return status;
  }
  const kind = oneOf(raw.kind, "kind", JOURNAL_KINDS);
  if (!kind.ok) {
    return kind;
  }
  const minScale = oneOf(raw.minScale, "minScale", JOURNAL_SCALES);
  if (!minScale.ok) {
    return minScale;
  }
  const minUrgency = oneOf(raw.minUrgency, "minUrgency", JOURNAL_URGENCIES);
  if (!minUrgency.ok) {
    return minUrgency;
  }
  const arc = text(raw.arc, "arc", JOURNAL_LIMITS.arcChars);
  if (!arc.ok) {
    return arc;
  }
  const project = text(raw.project, "project", JOURNAL_LIMITS.projectChars);
  if (!project.ok) {
    return project;
  }
  const file = text(raw.file, "file", JOURNAL_LIMITS.pathChars);
  if (!file.ok) {
    return file;
  }
  const taskId = text(raw.taskId, "taskId", JOURNAL_LIMITS.taskIdChars);
  if (!taskId.ok) {
    return taskId;
  }
  const who = text(raw.who, "who", JOURNAL_LIMITS.whoChars);
  if (!who.ok) {
    return who;
  }
  // `division` names an arc's division; `team` is its name before divisions,
  // still read so a session on an older skill keeps its filter.
  const divisionField = raw.division == null ? "team" : "division";
  const team = text(raw[divisionField], divisionField, JOURNAL_LIMITS.teamChars);
  if (!team.ok) {
    return team;
  }
  if (raw.division != null && raw.team != null) {
    const old = text(raw.team, "team", JOURNAL_LIMITS.teamChars);
    if (!old.ok || old.value !== team.value) {
      return refuse("team", "division and team name different divisions. team is the old name of division: give one.");
    }
  }
  const role = oneOf(raw.role, "role", ARC_ROLES);
  if (!role.ok) {
    return role;
  }
  const needle = text(raw.text, "text", JOURNAL_LIMITS.textChars);
  if (!needle.ok) {
    return needle;
  }
  const runtime = flag(raw.runtime, "runtime");
  if (!runtime.ok) {
    return runtime;
  }
  const history = flag(raw.history, "history");
  if (!history.ok) {
    return history;
  }
  const limit = wholeNumber(raw.limit, "limit", 1, JOURNAL_LIMITS.maxLimit);
  if (!limit.ok) {
    return limit;
  }
  const span = timeWindow(raw, opts.nowMs);
  if (!span.ok) {
    return span;
  }
  const cursorText = text(raw.cursor, "cursor", 32);
  if (!cursorText.ok) {
    return cursorText;
  }
  const cursor = cursorText.value === null ? null : decodeJournalCursor(cursorText.value);
  if (cursorText.value !== null && cursor === null) {
    return refuse("cursor", "cursor is not one a journal read returned; read again without it.");
  }
  return {
    ok: true,
    value: {
      // A division's read is the whole division wherever the reader sits:
      // past its own branch, still inside its tree.
      scope: scope.value ?? (team.value !== null && opts.defaultScope === "branch" ? "tree" : opts.defaultScope),
      sinceMs: span.value.sinceMs,
      untilMs: span.value.untilMs,
      status: status.value,
      kind: kind.value,
      minScale: minScale.value,
      minUrgency: minUrgency.value,
      arc: arc.value,
      project: project.value,
      file: file.value,
      taskId: taskId.value,
      who: who.value,
      team: team.value,
      role: role.value,
      text: needle.value,
      runtime: runtime.value,
      history: history.value,
      limit: limit.value ?? JOURNAL_LIMITS.defaultLimit,
      cursor,
    },
  };
}
