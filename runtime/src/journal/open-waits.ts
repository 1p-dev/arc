import type { DatabaseSync } from "node:sqlite";
import type { JournalStatus, JournalWait, JournalWaitKind } from "./fields.js";
import { createTaskLatestReader } from "./task-status.js";

/**
 * A session's open waits, as the run-end check reads them
 * (`gateway/open-wait-check.ts`): the status entries it wrote itself (never the
 * runtime's own rows, which name no task) that are `waiting` or `blocked` and
 * are still their task's latest entry, by any writer (`task-status.ts`: a
 * manager's close closes a worker's task too). Only entries newer than
 * `maxAgeMs` count: a wait left a week or more is history, and turning it back
 * would nudge every old session at once the day the check ships (lead, 1 Dec
 * 2026: 105 open waits on mai then, 15 over a week old). Newest first, at most
 * `limit`.
 *
 * And the marks the check keeps (`journal_wait_checks`, schema version 8): one
 * row per entry it acted on, read back per task, so a session that answers the
 * turn with another unnamed entry for the same task is not turned back again
 * but goes up to its manager (review of S2: per entry, every new entry was a
 * fresh turn, forever, and the manager never heard).
 */

export type OpenWait = {
  entryId: number;
  at: number;
  taskId: string;
  project: string | null;
  status: Extract<JournalStatus, "waiting" | "blocked">;
  note: string;
  headline: string | null;
  waitsOn: JournalWait | null;
};

export type OpenWaitMark = { toldAt: number; escalatedAt: number | null };

/** Rows one read walks, at most: a session writes a few entries an hour. */
const SCAN_ROWS = 500;

type Row = {
  id: number;
  at: number;
  task_id: string;
  project: string | null;
  status: string;
  note: string;
  headline: string | null;
  wait_kind: string | null;
  wait_ref: string | null;
};

export function readOpenWaits(
  db: DatabaseSync,
  params: { sessionKey: string; nowMs: number; maxAgeMs: number; limit: number },
): OpenWait[] {
  const rows = db
    .prepare(
      `SELECT id, at, task_id, project, status, note, headline, wait_kind, wait_ref
         FROM journal_entries INDEXED BY idx_journal_entries_session
        WHERE session_key = ? AND at >= ? AND runtime = 0
        ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(params.sessionKey, params.nowMs - params.maxAgeMs, SCAN_ROWS) as Array<Row & { task_id: string | null }>;
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const seen = new Set<string>();
  const open: OpenWait[] = [];
  for (const row of rows) {
    if (row.task_id === null) {
      continue;
    }
    const key = JSON.stringify([row.task_id, row.project]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (row.status !== "waiting" && row.status !== "blocked") {
      continue;
    }
    // Still the task's latest, by anyone: a later entry moved it on, or closed it.
    if (latestOf(row.task_id, row.project)?.id !== row.id) {
      continue;
    }
    open.push({
      entryId: row.id,
      at: row.at,
      taskId: row.task_id,
      project: row.project,
      status: row.status,
      note: row.note,
      headline: row.headline,
      waitsOn: row.wait_kind && row.wait_ref ? { kind: row.wait_kind as JournalWaitKind, ref: row.wait_ref } : null,
    });
    if (open.length >= params.limit) {
      break;
    }
  }
  return open;
}

/** The status of a task now, by its latest entry in `project`; null when nobody wrote it there. */
export function readTaskStatus(db: DatabaseSync, taskId: string, project: string | null): JournalStatus | null {
  return (
    createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null })(taskId, project)
      ?.status ?? null
  );
}

/**
 * The marks of each wait's task, keyed by the wait's entry: when this session was first turned back on any entry of
 * that task (still kept), and when its manager was first told. A task with no mark has none.
 */
export function readOpenWaitMarks(
  db: DatabaseSync,
  sessionKey: string,
  waits: ReadonlyArray<Pick<OpenWait, "entryId" | "taskId" | "project">>,
): Map<number, OpenWaitMark> {
  const marks = new Map<number, OpenWaitMark>();
  if (waits.length === 0) {
    return marks;
  }
  const rows = db
    .prepare(
      `SELECT e.task_id AS task_id, e.project AS project, MIN(c.told_at) AS told_at, MIN(c.escalated_at) AS escalated_at
         FROM journal_wait_checks c JOIN journal_entries e ON e.id = c.entry_id
        WHERE c.session_key = ? AND e.task_id IN (SELECT value FROM json_each(?))
        GROUP BY e.task_id, e.project`,
    )
    .all(sessionKey, JSON.stringify([...new Set(waits.map((wait) => wait.taskId))])) as Array<{
    task_id: string;
    project: string | null;
    told_at: number;
    escalated_at: number | null;
  }>;
  const byTask = new Map(rows.map((row) => [JSON.stringify([row.task_id, row.project]), row]));
  for (const wait of waits) {
    const row = byTask.get(JSON.stringify([wait.taskId, wait.project]));
    if (row) {
      marks.set(wait.entryId, { toldAt: row.told_at, escalatedAt: row.escalated_at });
    }
  }
  return marks;
}

/** The writer was turned back on these entries at `at`; an entry marked already keeps its first time. */
export function markOpenWaitsTold(
  db: DatabaseSync,
  params: { sessionKey: string; entryIds: readonly number[]; at: number },
): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO journal_wait_checks (entry_id, session_key, told_at) VALUES (?, ?, ?)",
  );
  for (const id of params.entryIds) {
    insert.run(id, params.sessionKey, params.at);
  }
}

/**
 * The writer's manager was told of these entries at `at`. An entry the session was never turned back on itself (a
 * later entry of a task it was turned back on) gets its row here; one told already keeps its first times.
 */
export function markOpenWaitsEscalated(
  db: DatabaseSync,
  params: { sessionKey: string; entryIds: readonly number[]; at: number },
): void {
  const upsert = db.prepare(
    `INSERT INTO journal_wait_checks (entry_id, session_key, told_at, escalated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(entry_id) DO UPDATE SET escalated_at = COALESCE(escalated_at, excluded.escalated_at)`,
  );
  for (const id of params.entryIds) {
    upsert.run(id, params.sessionKey, params.at, params.at);
  }
}
