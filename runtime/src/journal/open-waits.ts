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
    // Check task-latest before recording `seen`: a newer entry whose clock stepped back
    // must not be shadowed by an older row that sorted ahead on `at DESC`.
    if (latestOf(row.task_id, row.project)?.id !== row.id) {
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

/**
 * Subset of `entryIds` that still exist as non-runtime `waiting` or `blocked`
 * rows and are still their task's latest entry under `task-status.ts` (by any
 * writer, per project). Uses one primary-key lookup per id plus one probe of
 * `idx_journal_entries_task` per distinct task.
 */
export function filterStillLatestOpenWaitEntryIds(db: DatabaseSync, entryIds: readonly number[]): number[] {
  if (entryIds.length === 0) {
    return [];
  }
  const byId = db.prepare(
    `SELECT id, task_id, project, status
       FROM journal_entries
      WHERE id = ? AND runtime = 0`,
  );
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const seen = new Set<number>();
  const stillLatest: number[] = [];
  for (const id of entryIds) {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const row = byId.get(id) as
      | { id: number; task_id: string | null; project: string | null; status: string }
      | undefined;
    if (!row || row.task_id === null || (row.status !== "waiting" && row.status !== "blocked")) {
      continue;
    }
    if (latestOf(row.task_id, row.project)?.id === row.id) {
      stillLatest.push(row.id);
    }
  }
  return stillLatest;
}

/**
 * Drops unescalated `told_at` marks for a queued `open-wait` turn that was dropped before delivery, so a later
 * waiting entry for the same task is not escalated as if the session had received and ignored the dropped turn.
 */
export function clearOpenWaitToldMarks(db: DatabaseSync, entryIds: readonly number[]): void {
  const remove = db.prepare("DELETE FROM journal_wait_checks WHERE entry_id = ? AND escalated_at IS NULL");
  for (const id of entryIds) {
    remove.run(id);
  }
}

/** Clears `escalated_at` marks for a queued manager escalation that was dropped before delivery. */
export function clearOpenWaitEscalatedMarks(db: DatabaseSync, entryIds: readonly number[]): void {
  const clear = db.prepare("UPDATE journal_wait_checks SET escalated_at = NULL WHERE entry_id = ?");
  for (const id of entryIds) {
    clear.run(id);
  }
}

/** Removes stale-wait flags for still-open entries whose batched notice was dropped before delivery. */
export function clearStaleWaitFlags(db: DatabaseSync, entryIds: readonly number[]): void {
  const remove = db.prepare("DELETE FROM journal_stale_wait_flags WHERE entry_id = ?");
  for (const id of entryIds) {
    remove.run(id);
  }
}

export type AgedNamedWait = OpenWait & {
  who: string;
  sessionKey: string;
  managerKey: string | null;
  rootKey: string;
  waitsOn: JournalWait;
};

type AgedWaitRow = Row & {
  who: string;
  session_key: string;
  manager_key: string | null;
  root_key: string;
  task_id: string | null;
};

/**
 * Open `waiting` or `blocked` entries whose `waitsOn` names a `session`, `review`, or `task` (no time set), aged between
 * `minAgeMs` and `maxAgeMs`, not yet marked in `journal_stale_wait_flags`, and still their task's latest entry.
 * Uses two bounded B-tree range seeks on `idx_journal_entries_status` (`waiting`, `blocked`), never a table scan.
 */
export function readAgedSessionOrTaskWaits(
  db: DatabaseSync,
  params: { nowMs: number; minAgeMs: number; maxAgeMs: number; limit: number },
): AgedNamedWait[] {
  const minAt = params.nowMs - params.maxAgeMs;
  const maxAt = params.nowMs - params.minAgeMs;
  if (maxAt < minAt || params.limit <= 0) {
    return [];
  }
  const stmt = db.prepare(
    `SELECT e.id, e.at, e.who, e.session_key, e.manager_key, e.root_key, e.task_id, e.project, e.status, e.note, e.headline, e.wait_kind, e.wait_ref
       FROM journal_entries e INDEXED BY idx_journal_entries_status
       LEFT JOIN journal_stale_wait_flags f ON f.entry_id = e.id
      WHERE e.status = ?
        AND e.at >= ? AND e.at <= ?
        AND e.runtime = 0
        AND e.wait_kind IN ('session', 'review', 'task')
        AND e.task_id IS NOT NULL
        AND f.entry_id IS NULL
      ORDER BY e.at DESC, e.id DESC
      LIMIT ?`,
  );
  const scanCap = Math.min(SCAN_ROWS, Math.max(params.limit * 2, params.limit));
  const waiting = stmt.all("waiting", minAt, maxAt, scanCap) as AgedWaitRow[];
  const blocked = stmt.all("blocked", minAt, maxAt, scanCap) as AgedWaitRow[];
  const merged = [...waiting, ...blocked].toSorted((a, b) => b.at - a.at || b.id - a.id);
  if (merged.length === 0) {
    return [];
  }
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const seen = new Set<string>();
  const open: AgedNamedWait[] = [];
  for (const row of merged) {
    if (
      row.task_id === null ||
      (row.status !== "waiting" && row.status !== "blocked") ||
      (row.wait_kind !== "session" && row.wait_kind !== "review" && row.wait_kind !== "task") ||
      !row.wait_ref
    ) {
      continue;
    }
    // Check task-latest before recording `seen` so an older row with a later clock
    // cannot shadow the task's actual latest entry on `at DESC`.
    if (latestOf(row.task_id, row.project)?.id !== row.id) {
      continue;
    }
    const key = JSON.stringify([row.task_id, row.project]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    open.push({
      entryId: row.id,
      at: row.at,
      who: row.who,
      sessionKey: row.session_key,
      managerKey: row.manager_key,
      rootKey: row.root_key,
      taskId: row.task_id,
      project: row.project,
      status: row.status,
      note: row.note,
      headline: row.headline,
      waitsOn: { kind: row.wait_kind, ref: row.wait_ref },
    });
    if (open.length >= params.limit) {
      break;
    }
  }
  return open;
}

/** An open journal wait naming a session (`session` or `review`), as the boot re-check reads it. */
export type OpenSessionWait = { entryId: number; at: number; sessionKey: string; ref: string };

/**
 * Open `waiting` or `blocked` entries whose `waitsOn` names a `session` or `review`, written in the last `maxAgeMs`, still their
 * task's latest entry, newest first and at most `limit` in all: the gateway's one boot pass over session waits whose
 * session ended while it was down (`gateway/session-wait-boot-check.ts`). Two bounded range seeks on
 * `idx_journal_entries_status`, never a table scan; a stale-wait flag does not close a wait, so flagged ones count.
 */
export function readOpenSessionWaits(
  db: DatabaseSync,
  params: { nowMs: number; maxAgeMs: number; limit: number },
): OpenSessionWait[] {
  if (params.limit <= 0) {
    return [];
  }
  const stmt = db.prepare(
    `SELECT id, at, session_key, task_id, project, wait_ref
       FROM journal_entries INDEXED BY idx_journal_entries_status
      WHERE status = ? AND at >= ? AND runtime = 0 AND wait_kind IN ('session', 'review') AND wait_ref IS NOT NULL
        AND task_id IS NOT NULL
      ORDER BY at DESC, id DESC
      LIMIT ?`,
  );
  type SessionWaitRow = {
    id: number;
    at: number;
    session_key: string;
    task_id: string;
    project: string | null;
    wait_ref: string;
  };
  const minAt = params.nowMs - params.maxAgeMs;
  const rows = [
    ...(stmt.all("waiting", minAt, params.limit) as SessionWaitRow[]),
    ...(stmt.all("blocked", minAt, params.limit) as SessionWaitRow[]),
  ].toSorted((a, b) => b.at - a.at || b.id - a.id);
  if (rows.length === 0) {
    return [];
  }
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const open: OpenSessionWait[] = [];
  for (const row of rows) {
    if (open.length >= params.limit) {
      break;
    }
    if (latestOf(row.task_id, row.project)?.id !== row.id) {
      continue;
    }
    open.push({ entryId: row.id, at: row.at, sessionKey: row.session_key, ref: row.wait_ref });
  }
  return open;
}

/** Records that the periodic stale-wait sweep flagged these entries at `at`; an entry marked already keeps its time. */
export function markStaleWaitsFlagged(
  db: DatabaseSync,
  params: { entries: ReadonlyArray<{ entryId: number; sessionKey: string }>; at: number },
): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO journal_stale_wait_flags (entry_id, session_key, flagged_at) VALUES (?, ?, ?)",
  );
  for (const entry of params.entries) {
    insert.run(entry.entryId, entry.sessionKey, params.at);
  }
}

const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(["active", "waiting", "blocked"]);

/**
 * Distinct open non-runtime tasks (`active`, `waiting`, or `blocked` as the task's latest entry by any writer)
 * held by one session, walked newest first via `idx_journal_entries_session` (bounded by `SCAN_ROWS`, no full scan).
 */
export function countSessionJournalTasks(db: DatabaseSync, sessionKey: string): number {
  const rows = db
    .prepare(
      `SELECT id, task_id, project, status
         FROM journal_entries INDEXED BY idx_journal_entries_session
        WHERE session_key = ? AND runtime = 0 AND task_id IS NOT NULL
        ORDER BY at DESC, id DESC
        LIMIT ?`,
    )
    .all(sessionKey, SCAN_ROWS) as Array<{
    id: number;
    task_id: string | null;
    project: string | null;
    status: string;
  }>;
  if (rows.length === 0) {
    return 0;
  }
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const seen = new Set<string>();
  let openCount = 0;
  for (const row of rows) {
    if (row.task_id === null) {
      continue;
    }
    const key = JSON.stringify([row.task_id, row.project]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (!OPEN_TASK_STATUSES.has(row.status)) {
      continue;
    }
    const latest = latestOf(row.task_id, row.project);
    if (latest && OPEN_TASK_STATUSES.has(latest.status)) {
      openCount += 1;
    }
  }
  return openCount;
}
