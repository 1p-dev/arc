/**
 * The arc journal's fields: what an entry holds, what a read filters on, and
 * their bounds (private-repo/1p/plans/arc/PLAN.md, "The journal").
 *
 * The one validator. The `journal` tool and the `journal.append` and
 * `journal.query` gateway methods each call it once, on what arrived, and work
 * on the parsed value after that. A refusal names the field and says what it
 * takes; it never repeats the value, because a refusal reaches the log and the
 * value is an agent's free text.
 *
 * Paths are data here. They are stored and matched, never opened, so nothing
 * resolves them; a control character is refused because no real path carries
 * one and a reader shown the entry should see what was written.
 *
 * A note is masked with `redactSensitiveText` as it is parsed, the masking
 * `sessions_history` and teammate delivery use, so a pasted token is never
 * stored and never served to any reader (PLAN.md, "Approvals and secrets";
 * review of lane C, finding 3).
 */

import { redactSensitiveText } from "../logging/redact.js";
import type { ArcRole } from "../sessions/session-role.js";

export const JOURNAL_STATUSES = ["active", "waiting", "blocked", "completed", "failed"] as const;
export type JournalStatus = (typeof JOURNAL_STATUSES)[number];

export const JOURNAL_SCOPES = ["branch", "tree", "all"] as const;
export type JournalScope = (typeof JOURNAL_SCOPES)[number];

export const JOURNAL_LIMITS = {
  noteChars: 1_000,
  files: 20,
  pathChars: 512,
  taskIdChars: 128,
  whoChars: 256,
  /** A team id (`sessions/arc-team.ts`). */
  teamChars: 64,
  textChars: 200,
  /** 30 days: a reader asks for minutes or hours; `since` reaches further back. */
  withinMinutesMax: 30 * 24 * 60,
  defaultLimit: 20,
  maxLimit: 100,
} as const;

export type JournalWriteFields = {
  status: JournalStatus;
  note: string;
  taskId: string | null;
  files: string[];
};

export type JournalCursor = { at: number; id: number };

export type JournalReadFilters = {
  scope: JournalScope;
  sinceMs: number | null;
  untilMs: number | null;
  status: JournalStatus | null;
  file: string | null;
  taskId: string | null;
  who: string | null;
  /** Only entries whose set of team ids holds this one: the team and every team below it. */
  team: string | null;
  role: ArcRole | null;
  text: string | null;
  limit: number;
  cursor: JournalCursor | null;
};

export type JournalFieldRefusal = { ok: false; field: string; message: string };
export type Parsed<T> = { ok: true; value: T } | JournalFieldRefusal;

const refuse = (field: string, message: string): JournalFieldRefusal => ({ ok: false, field, message });

const TAB = 0x09;
const LINE_FEED = 0x0a;
const NOTE_KEEPS: ReadonlySet<number> = new Set([TAB, LINE_FEED]);

/**
 * A C0 control, DEL or C1 control in `text`, other than those `keeps` allows.
 * Wider than `hasControlCharacter` in search/ (which stops at DEL) because a C1
 * control such as U+009B is a terminal escape too.
 */
export function hasJournalControlCharacter(text: string, keeps: ReadonlySet<number> = new Set()): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if ((code < 0x20 || (code >= 0x7f && code <= 0x9f)) && !keeps.has(code)) {
      return true;
    }
  }
  return false;
}

/** A bounded single-line string, trimmed; null when absent or blank. */
function optionalText(raw: unknown, field: string, max: number): Parsed<string | null> {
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
  if (hasJournalControlCharacter(value)) {
    return refuse(field, `${field} contains a control character.`);
  }
  return { ok: true, value };
}

function status(raw: unknown, field: string): Parsed<JournalStatus | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  return typeof raw === "string" && (JOURNAL_STATUSES as readonly string[]).includes(raw)
    ? { ok: true, value: raw as JournalStatus }
    : refuse(field, `${field} must be one of ${JOURNAL_STATUSES.join(", ")}.`);
}

function files(raw: unknown): Parsed<string[]> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return refuse("files", "files must be a list of paths.");
  }
  if (raw.length > JOURNAL_LIMITS.files) {
    return refuse("files", `files holds at most ${JOURNAL_LIMITS.files} paths.`);
  }
  const seen = new Set<string>();
  for (const [index, item] of raw.entries()) {
    const path = optionalText(item, `files[${index}]`, JOURNAL_LIMITS.pathChars);
    if (!path.ok) {
      return path;
    }
    if (path.value === null) {
      return refuse(`files[${index}]`, `files[${index}] is empty.`);
    }
    seen.add(path.value);
  }
  return { ok: true, value: [...seen] };
}

/** What a write must carry: a status and a note; a task id and files are optional. */
export function parseJournalWrite(raw: Record<string, unknown>): Parsed<JournalWriteFields> {
  const parsedStatus = status(raw.status, "status");
  if (!parsedStatus.ok) {
    return parsedStatus;
  }
  if (parsedStatus.value === null) {
    return refuse("status", `status is required: one of ${JOURNAL_STATUSES.join(", ")}.`);
  }
  if (raw.note === undefined || raw.note === null || (typeof raw.note === "string" && !raw.note.trim())) {
    return refuse("note", "note is required: a short line on what this session is doing or has done.");
  }
  if (typeof raw.note !== "string") {
    return refuse("note", "note must be a string.");
  }
  const note = raw.note.trim();
  if (note.length > JOURNAL_LIMITS.noteChars) {
    return refuse("note", `note is longer than ${JOURNAL_LIMITS.noteChars} characters.`);
  }
  if (hasJournalControlCharacter(note, NOTE_KEEPS)) {
    return refuse("note", "note contains a control character.");
  }
  const masked = redactSensitiveText(note);
  const taskId = optionalText(raw.taskId, "taskId", JOURNAL_LIMITS.taskIdChars);
  if (!taskId.ok) {
    return taskId;
  }
  const parsedFiles = files(raw.files);
  if (!parsedFiles.ok) {
    return parsedFiles;
  }
  return {
    ok: true,
    value: { status: parsedStatus.value, note: masked, taskId: taskId.value, files: parsedFiles.value },
  };
}
