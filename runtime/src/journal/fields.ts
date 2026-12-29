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

import { readLockResource } from "../locks/validate.js";
import { redactSensitiveText } from "../logging/redact.js";
import type { ArcRole } from "../sessions/session-role.js";
import { hasJournalControlCharacter } from "./control-characters.js";
import { parseHeadlineField } from "./headline-field.js";

export { hasJournalControlCharacter };

/**
 * Where the writer's work stands. `stopped` is a task that was stopped or
 * called off before it was finished: neither `completed`, which is for
 * finished work, nor `waiting`, which a program cannot tell from a real wait
 * (test arc 7, 2026-11-11).
 */
export const JOURNAL_STATUSES = ["active", "waiting", "blocked", "stopped", "completed", "failed"] as const;
export type JournalStatus = (typeof JOURNAL_STATUSES)[number];

/** `status`: where the writer's work stands. `event`: something happened (a task in or out, blocked, handed off, escalated, a decision). */
export const JOURNAL_KINDS = ["status", "event"] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

/** What an entry is about, smallest first: a micro-task, one agent's task, a team's or division's deliverable, the arc's direction. */
export const JOURNAL_SCALES = ["step", "task", "milestone", "goal"] as const;
export type JournalScale = (typeof JOURNAL_SCALES)[number];

/** How much it matters, least first. */
export const JOURNAL_URGENCIES = ["routine", "notable", "major", "emergency"] as const;
export type JournalUrgency = (typeof JOURNAL_URGENCIES)[number];

/**
 * What a `waiting` or `blocked` status entry waits on (`waitsOn`), so the
 * runtime can wake its writer when that thing produces its result or ends,
 * and can tell an open wait that names nothing (the plan repo,
 * open-work-surfaces plan; Frank, 1 Dec 2026: "the
 * stall recorder's report sat unread for hours"). `session`: a session key;
 * `review`: the session key checking your work; `task`: another session's
 * journal task id; `run`: a run-notice endpoint id; `question`: an operator
 * question id; `lock`: a lock name; `time`: an ISO time; `report`: a
 * diagnostic report's name (`JOURNAL_WAIT_REPORTS`).
 */
export const JOURNAL_WAIT_KINDS = ["session", "review", "task", "run", "question", "lock", "time", "report"] as const;
export type JournalWaitKind = (typeof JOURNAL_WAIT_KINDS)[number];
export type JournalWait = { kind: JournalWaitKind; ref: string };

/** The reports a wait may name: the steady-state block recorder's (`infra/steady-block-profiler.ts`). */
export const JOURNAL_WAIT_REPORTS = ["steady-block"] as const;

/** The statuses a wait may be named on: the two that say the writer waits. */
const WAITING_STATUSES: ReadonlySet<string> = new Set(["waiting", "blocked"]);

export const JOURNAL_SCOPES = ["branch", "tree", "all"] as const;
export type JournalScope = (typeof JOURNAL_SCOPES)[number];

/** What a read names as its project to read every project's entries, the untagged among them. */
export const JOURNAL_ALL_PROJECTS = "all";

export const JOURNAL_LIMITS = {
  noteChars: 1_000,
  /** An event is one short plaintext line. */
  eventNoteChars: 300,
  /** The most a write may send as its note, which is then trimmed to its limit; past it, refused. */
  noteInputChars: 4_000,
  files: 20,
  pathChars: 512,
  taskIdChars: 128,
  /** A wait's ref: a session key, a task id, an endpoint, question or lock id, an ISO time or a report name. */
  waitRefChars: 256,
  /** How far ahead a `time` wait may name: a week, past which a wait is not one but a plan. */
  waitAheadMs: 7 * 24 * 60 * 60_000,
  whoChars: 256,
  /** A team id (`sessions/arc-team.ts`). */
  teamChars: 64,
  /** An arc's identifier: the session key at the top of its tree. */
  arcChars: 256,
  /** A project's id or its name, as a read names it. */
  projectChars: 256,
  textChars: 200,
  /** 30 days: a reader asks for minutes or hours; `since` reaches further back. */
  withinMinutesMax: 30 * 24 * 60,
  defaultLimit: 20,
  maxLimit: 100,
} as const;

export type JournalWriteFields = {
  kind: JournalKind;
  scale: JournalScale;
  urgency: JournalUrgency;
  status: JournalStatus;
  note: string;
  /** The note masked and whole, before any cut: what a replay is told apart by (`service.ts`). */
  wholeNote: string;
  taskId: string | null;
  files: string[];
  /** What the writer is told when its note or headline was trimmed to fit or had ids stripped; null when untouched. */
  warning: string | null;
  /** The entry's short human line (`shared/headline.ts`); absent when none was given. */
  headline?: string;
  /** What a `waiting` or `blocked` status waits on; absent when none was named. */
  waitsOn?: JournalWait;
};

export type JournalCursor = { at: number; id: number };

export type JournalReadFilters = {
  scope: JournalScope;
  sinceMs: number | null;
  untilMs: number | null;
  status: JournalStatus | null;
  kind: JournalKind | null;
  /** This scale and everything above it. */
  minScale: JournalScale | null;
  /** This urgency and everything above it. */
  minUrgency: JournalUrgency | null;
  /** Only entries written inside this arc (its identifier, as entries carry it). */
  arc: string | null;
  /**
   * The project the read asked for: a project's id or exact name, or
   * `JOURNAL_ALL_PROJECTS`; null when it named none, which keeps to the
   * reader's own. The service resolves it (`service.ts`), as it resolves the scope.
   */
  project: string | null;
  file: string | null;
  taskId: string | null;
  who: string | null;
  /**
   * Only entries whose set of division ids holds this one: the division and
   * every division below it. Read from `division`, or `team`, its old name;
   * kept as `team` here, as the journal's `teams` column and table are.
   */
  team: string | null;
  role: ArcRole | null;
  text: string | null;
  /** Include the runtime's own task rows, which a read leaves out by default. */
  runtime: boolean;
  /** Include entries a later one of their task superseded; a read shows each task's latest only by default. */
  history: boolean;
  limit: number;
  cursor: JournalCursor | null;
};

export type JournalFieldRefusal = { ok: false; field: string; message: string };
export type Parsed<T> = { ok: true; value: T } | JournalFieldRefusal;

const refuse = (field: string, message: string): JournalFieldRefusal => ({ ok: false, field, message });

const TAB = 0x09;
const LINE_FEED = 0x0a;
const NOTE_KEEPS: ReadonlySet<number> = new Set([TAB, LINE_FEED]);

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

function required<T extends string>(raw: unknown, field: string, values: readonly T[]): Parsed<T> {
  if (raw === undefined || raw === null) {
    return refuse(field, `${field} is required: one of ${values.join(", ")}.`);
  }
  return typeof raw === "string" && (values as readonly string[]).includes(raw)
    ? { ok: true, value: raw as T }
    : refuse(field, `${field} must be one of ${values.join(", ")}.`);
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

/** The statuses that say work is under way: a status entry with one of them names its task. */
const UNDER_WAY_STATUSES: ReadonlySet<string> = new Set(["active", "waiting", "blocked"]);

/**
 * What a write must carry (Frank, 2026-11-10: a session is asked for the set
 * of fields and gets an error if it leaves one out): a kind, a scale, an
 * urgency, a status and a note; files are optional, and so is a task id,
 * except on a status entry that is active, waiting or blocked. The system's
 * own task events fill every field themselves.
 */
export function parseJournalWrite(
  raw: Record<string, unknown>,
  options: { nowMs?: number } = {},
): Parsed<JournalWriteFields> {
  const kind = required(raw.kind, "kind", JOURNAL_KINDS);
  if (!kind.ok) {
    return kind;
  }
  const scale = required(raw.scale, "scale", JOURNAL_SCALES);
  if (!scale.ok) {
    return scale;
  }
  const urgency = required(raw.urgency, "urgency", JOURNAL_URGENCIES);
  if (!urgency.ok) {
    return urgency;
  }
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
  // Bounded before anything copies it.
  if (raw.note.length > JOURNAL_LIMITS.noteInputChars) {
    return refuse("note", `note is longer than ${JOURNAL_LIMITS.noteInputChars} characters: a note is a line or two.`);
  }
  // Masked whole and only then cut, so the cut never leaves a piece of a
  // secret that the mask would have caught in full.
  const wholeNote = redactSensitiveText(raw.note.trim());
  const fitted = fitNote(wholeNote, kind.value);
  // Checked on what is kept: a stray control character in the part cut away
  // costs the entry nothing. An event is one plaintext line: no line break or tab either.
  if (hasJournalControlCharacter(fitted.note, kind.value === "event" ? new Set() : NOTE_KEEPS)) {
    return refuse("note", `note contains a control character${kind.value === "event" ? " or a line break" : ""}.`);
  }
  const taskId = optionalText(raw.taskId, "taskId", JOURNAL_LIMITS.taskIdChars);
  if (!taskId.ok) {
    return taskId;
  }
  // A status that says work is under way names the work: one with no task id is no task's, so nobody can read where
  // it stands or close it (A-1126-18, 26 Nov 2026: on mai, 89 such entries in a month). An event, and an entry that
  // ends work, may still name none.
  if (kind.value === "status" && UNDER_WAY_STATUSES.has(parsedStatus.value) && taskId.value === null) {
    return refuse(
      "taskId",
      `taskId is required for a status entry that is ${parsedStatus.value}: name the task it is about (the id your lead gave you, or one of your own), and use the same taskId on every entry about it.`,
    );
  }
  const parsedFiles = files(raw.files);
  if (!parsedFiles.ok) {
    return parsedFiles;
  }
  const parsedHeadline = parseHeadlineField(raw.headline, JOURNAL_LIMITS.noteInputChars, { stripIds: true });
  if (!parsedHeadline.ok) {
    return parsedHeadline;
  }
  const parsedWait = parseWaitsOn(raw.waitsOn, {
    kind: kind.value,
    status: parsedStatus.value,
    nowMs: options.nowMs ?? Date.now(),
  });
  if (!parsedWait.ok) {
    return parsedWait;
  }
  const warnings = [fitted.warning, parsedHeadline.value.warning].filter((line): line is string => line !== null);
  return {
    ok: true,
    value: {
      kind: kind.value,
      scale: scale.value,
      urgency: urgency.value,
      status: parsedStatus.value,
      note: fitted.note,
      wholeNote,
      taskId: taskId.value,
      files: parsedFiles.value,
      warning: warnings.length > 0 ? warnings.join(" ") : null,
      ...(parsedHeadline.value.headline ? { headline: parsedHeadline.value.headline } : {}),
      ...(parsedWait.value ? { waitsOn: parsedWait.value } : {}),
    },
  };
}

/**
 * `waitsOn`: what a waiting or blocked status waits on, checked for its shape
 * here. Whether the thing it names is there and still open is read where the
 * runtime acts on the wait, at the run's end, since a ref valid now may end a
 * minute later. Only a `time`, which needs no read, is held to the future
 * (and at most `waitAheadMs` ahead), and a `report` to the names known.
 */
function parseWaitsOn(
  raw: unknown,
  entry: { kind: JournalKind; status: JournalStatus; nowMs: number },
): Parsed<JournalWait | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (entry.kind !== "status" || !WAITING_STATUSES.has(entry.status)) {
    return refuse("waitsOn", "waitsOn goes only on a status entry that is waiting or blocked.");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return refuse("waitsOn", `waitsOn must be an object: { kind, ref }, kind one of ${JOURNAL_WAIT_KINDS.join(", ")}.`);
  }
  const fields = raw as Record<string, unknown>;
  const extra = Object.keys(fields).filter((key) => key !== "kind" && key !== "ref");
  if (extra.length > 0) {
    return refuse("waitsOn", "waitsOn takes only kind and ref.");
  }
  const waitKind = required(fields.kind, "waitsOn.kind", JOURNAL_WAIT_KINDS);
  if (!waitKind.ok) {
    return waitKind;
  }
  const max = waitKind.value === "task" ? JOURNAL_LIMITS.taskIdChars : JOURNAL_LIMITS.waitRefChars;
  const ref = optionalText(fields.ref, "waitsOn.ref", max);
  if (!ref.ok) {
    return ref;
  }
  if (ref.value === null) {
    return refuse("waitsOn.ref", `waitsOn.ref is required: ${WAIT_REF_SHAPES[waitKind.value]}.`);
  }
  // Never stored if it looks like a secret, as a note's secret is masked: a run_notice URL, or its path segment, is
  // the credential that posts a result (review of #722, P1).
  if (redactSensitiveText(ref.value) !== ref.value) {
    return refuse(
      "waitsOn.ref",
      "waitsOn.ref looks like a secret, which is never stored: for a run, send the id run_notice gives you, never its URL.",
    );
  }
  if (waitKind.value === "lock") {
    // As the lock tool stores the name (lowercased), so the check and a later lookup match the lock's rows.
    const resource = readLockResource(ref.value);
    return typeof resource === "string"
      ? { ok: true, value: { kind: "lock", ref: resource } }
      : refuse("waitsOn.ref", `a lock wait names a lock: ${resource.error}.`);
  }
  if (waitKind.value === "run" && !RUN_ENDPOINT_ID.test(ref.value)) {
    return refuse(
      "waitsOn.ref",
      `a run wait names the id run_notice gives you (${RUN_ENDPOINT_ID_EXAMPLE}), never its URL.`,
    );
  }
  if (waitKind.value === "time") {
    return parseWaitTime(ref.value, entry.nowMs);
  }
  if (waitKind.value === "report" && !(JOURNAL_WAIT_REPORTS as readonly string[]).includes(ref.value)) {
    return refuse("waitsOn.ref", `a report wait names one of ${JOURNAL_WAIT_REPORTS.join(", ")}.`);
  }
  return { ok: true, value: { kind: waitKind.value, ref: ref.value } };
}

/** A run-notice endpoint's id (`infra/webhook-endpoints.ts` `mintEndpointId`): never its name, which is the URL's secret part. */
const RUN_ENDPOINT_ID = /^whk_[0-9a-f]{8,64}$/;
const RUN_ENDPOINT_ID_EXAMPLE = "whk_ followed by hex";

/** An ISO 8601 time with its zone said: `Z` or an offset. Without one, `Date.parse` reads it in the gateway's zone. */
const ISO_TIME_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** What each kind's ref is, for a refusal that says what to send. */
const WAIT_REF_SHAPES: Record<JournalWaitKind, string> = {
  session: "the session key you wait on",
  review: "the session key checking your work",
  task: "the taskId of the other session's task you wait on",
  run: "the id run_notice gave you (never its URL)",
  question: "the id of the operator question you asked",
  lock: "the lock's name",
  time: "an ISO 8601 time",
  report: `one of ${JOURNAL_WAIT_REPORTS.join(", ")}`,
};

/** A `time` wait: a real time, after now and at most `waitAheadMs` ahead, stored as ISO in UTC. */
function parseWaitTime(ref: string, nowMs: number): Parsed<JournalWait> {
  const atMs = ISO_TIME_WITH_ZONE.test(ref) ? Date.parse(ref) : Number.NaN;
  if (!Number.isFinite(atMs)) {
    return refuse("waitsOn.ref", "a time wait names an ISO 8601 time with its zone, such as 2026-12-01T18:00:00Z.");
  }
  if (atMs <= nowMs) {
    return refuse("waitsOn.ref", "a time wait names a time still to come.");
  }
  if (atMs - nowMs > JOURNAL_LIMITS.waitAheadMs) {
    return refuse("waitsOn.ref", "a time wait names a time at most 7 days ahead.");
  }
  return { ok: true, value: { kind: "time", ref: new Date(atMs).toISOString() } };
}

/**
 * A note past its limit is kept, cut to the limit with "…" at its end, and
 * its writer told: a refusal lost the only record of a decision (protocol
 * test 5, 2026-11-16: a manager's 300-plus-character event about a split was
 * refused, and nothing recorded the split). Entries have no field for the
 * rest, so the warning says where detail belongs.
 */
function fitNote(note: string, kind: JournalKind): { note: string; warning: string | null } {
  const max = kind === "event" ? JOURNAL_LIMITS.eventNoteChars : JOURNAL_LIMITS.noteChars;
  if (note.length <= max) {
    return { note, warning: null };
  }
  let cut = note.slice(0, max - 1);
  // Never half of a character a surrogate pair spells.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return {
    note: `${cut.trimEnd()}…`,
    warning: `The note was longer than ${max} characters${kind === "event" ? " for an event" : ""}, so it was written cut to fit, ending with "…". Keep a note to a line or two, and put the detail in a file whose path you name in files.`,
  };
}
