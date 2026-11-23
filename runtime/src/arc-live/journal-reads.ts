import type { DatabaseSync } from "node:sqlite";
import { entryExtras, readStoredChoices, type JournalEntryExtras } from "../journal/choices.js";
import type { JournalKind, JournalScale, JournalStatus, JournalUrgency } from "../journal/fields.js";
import { createTaskLatestReader } from "../journal/task-status.js";

/**
 * The two journal reads a live arc page needs that `journal.query` does not
 * answer in one call: each session's latest entry, and what still waits.
 * Neither takes the write lock; both leave out the runtime's own task rows,
 * as every journal read does unless asked (`journal/lifecycle-events.ts`).
 * Each session's entries are its own project's, so a read by session keeps to
 * the project of the session it names.
 */

/** A session's latest entry; its headline and a waiting entry's answer choices are absent when it has none. */
export type ArcLatestEntry = JournalEntryExtras & {
  id: number;
  at: number;
  kind: JournalKind;
  status: JournalStatus;
  taskId: string | null;
  note: string;
};

type Row = {
  id: number;
  at: number;
  session_key: string;
  kind: string;
  scale: string;
  urgency: string;
  status: string;
  task_id: string | null;
  note: string;
  project: string | null;
  headline: string | null;
  choices: string | null;
};

const COLUMNS = "id, at, session_key, kind, scale, urgency, status, task_id, note, project, headline, choices";

function latestOf(row: Row): ArcLatestEntry {
  return {
    id: row.id,
    at: row.at,
    // The table's CHECKs hold these to their values.
    kind: row.kind as JournalKind,
    status: row.status as JournalStatus,
    taskId: row.task_id,
    note: row.note,
    ...entryExtras(row.headline, readStoredChoices(row.choices)),
  };
}

/** Each session's newest entry: one probe of the session index per key; a key with none is absent. */
export function readLatestEntries(db: DatabaseSync, sessionKeys: readonly string[]): Map<string, ArcLatestEntry> {
  const probe = db.prepare(
    `SELECT ${COLUMNS} FROM journal_entries INDEXED BY idx_journal_entries_session
      WHERE session_key = ? AND runtime = 0 ORDER BY at DESC, id DESC LIMIT 1`,
  );
  const out = new Map<string, ArcLatestEntry>();
  for (const key of new Set(sessionKeys)) {
    const row = probe.get(key) as Row | undefined;
    if (row) {
      out.set(key, latestOf(row));
    }
  }
  return out;
}

/** What waits: the latest entry of a task that is `waiting` or `blocked`. */
export const WAITING_STATUSES: readonly JournalStatus[] = ["waiting", "blocked"];

export type ArcWaitingEntry = ArcLatestEntry & {
  sessionKey: string;
  scale: JournalScale;
  urgency: JournalUrgency;
};

/** Waiting entries one read walks before it stops and says it stopped. */
export const WAITING_SCAN_ROWS = 2_000;

/**
 * Every task of these sessions whose current status is `waiting` or `blocked`,
 * newest first, at most `limit`. A task's status is its latest entry's, by any
 * writer in the same project (`journal/task-status.ts`), so a manager's
 * `completed` closes a worker's wait. An entry naming no task is the
 * session's own word, current while the session has written nothing since
 * that names no task. "Since" is the order of writing, as for a task. A
 * waiting task named by sessions outside these is not theirs to list.
 * `truncated` when the walk or the limit cut the list.
 */
export function readWaitingEntries(
  db: DatabaseSync,
  sessionKeys: readonly string[],
  limit: number,
  scanRows: number = WAITING_SCAN_ROWS,
): { items: ArcWaitingEntry[]; truncated: boolean } {
  if (sessionKeys.length === 0) {
    return { items: [], truncated: false };
  }
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM journal_entries
        WHERE status IN (${WAITING_STATUSES.map(() => "?").join(", ")}) AND runtime = 0
          AND session_key IN (SELECT value FROM json_each(?))
        ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(...WAITING_STATUSES, JSON.stringify([...new Set(sessionKeys)]), scanRows + 1) as Row[];
  const taskLatest = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const ownLatest = db.prepare(
    `SELECT id FROM journal_entries INDEXED BY idx_journal_entries_session
      WHERE session_key = ? AND runtime = 0 AND task_id IS NULL ORDER BY id DESC LIMIT 1`,
  );
  const items: ArcWaitingEntry[] = [];
  let truncated = rows.length > scanRows;
  for (const row of rows.slice(0, scanRows)) {
    const current =
      row.task_id === null
        ? (ownLatest.get(row.session_key) as { id: number } | undefined)?.id === row.id
        : taskLatest(row.task_id, row.project)?.id === row.id;
    if (!current) {
      continue;
    }
    if (items.length === limit) {
      truncated = true;
      break;
    }
    items.push({
      ...latestOf(row),
      sessionKey: row.session_key,
      scale: row.scale as JournalScale,
      urgency: row.urgency as JournalUrgency,
    });
  }
  return { items, truncated };
}
