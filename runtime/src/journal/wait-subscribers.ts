import type { DatabaseSync } from "node:sqlite";
import { JOURNAL_SCALES, type JournalStatus, type JournalWait, type JournalWaitKind } from "./fields.js";
import { createTaskLatestReader } from "./task-status.js";

/**
 * Open journal waits subscribed to a single `(wait_kind, wait_ref)`, read
 * through the partial index `idx_journal_entries_wait` so waking never walks
 * the journal (`plan.md`, S3).
 *
 * A row matches only when it is still its task's latest entry under the
 * `task-status.ts` rule (any writer, per project): a wait whose task was later
 * moved on or closed by the writer or its manager is skipped.
 */

export type OpenWaitSubscriber = {
  entryId: number;
  at: number;
  sessionKey: string;
  taskId: string;
  project: string | null;
  status: Extract<JournalStatus, "waiting" | "blocked">;
  note: string;
  headline: string | null;
  waitsOn: JournalWait;
};

/** Candidate rows read from `idx_journal_entries_wait` per wake event, at most. */
export const DEFAULT_WAIT_SUBSCRIBER_SCAN = 200;

type WaitRow = {
  id: number;
  at: number;
  session_key: string;
  task_id: string | null;
  project: string | null;
  status: string;
  note: string;
  headline: string | null;
  wait_kind: string | null;
  wait_ref: string | null;
};

function toSubscriber(row: WaitRow): OpenWaitSubscriber | null {
  if (
    row.task_id === null ||
    (row.status !== "waiting" && row.status !== "blocked") ||
    !row.wait_kind ||
    !row.wait_ref
  ) {
    return null;
  }
  return {
    entryId: row.id,
    at: row.at,
    sessionKey: row.session_key,
    taskId: row.task_id,
    project: row.project,
    status: row.status,
    note: row.note,
    headline: row.headline,
    waitsOn: { kind: row.wait_kind as JournalWaitKind, ref: row.wait_ref },
  };
}

/**
 * Open waits naming `(kind, ref)`, newest first. Always seeks through
 * `idx_journal_entries_wait`, deduplicating per `(task_id, project)` via
 * `MAX(id)` BEFORE applying `LIMIT` so repeated rewrites by one waiter cannot
 * crowd out an older still-open wait (review-754.md, P3-1), and then checks
 * each candidate against `task-status.ts`.
 */
export function findOpenWaitSubscribers(
  db: DatabaseSync,
  params: {
    kind: JournalWaitKind;
    ref: string;
    /** When defined (including null), restricts matches to waits in that project (used by `task` waits). */
    project?: string | null;
    /** Session key never to include (e.g. the writer of a task update, or the session that ended). */
    excludeSessionKey?: string;
    /** When both `maxAgeMs` and `nowMs` are given, skips waits with `nowMs - row.at >= maxAgeMs`. */
    nowMs?: number;
    maxAgeMs?: number;
    limit?: number;
  },
): OpenWaitSubscriber[] {
  const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_WAIT_SUBSCRIBER_SCAN));
  const hasProject = params.project !== undefined;
  const projectClause = hasProject ? " AND project IS ?" : "";
  const sql = `SELECT e.id, e.at, e.session_key, e.task_id, e.project, e.status, e.note, e.headline, e.wait_kind, e.wait_ref
                 FROM (
                   SELECT task_id, project, MAX(id) AS latest_wait_id
                     FROM journal_entries INDEXED BY idx_journal_entries_wait
                    WHERE wait_kind = ? AND wait_ref = ? AND runtime = 0 AND task_id IS NOT NULL${projectClause}
                    GROUP BY task_id, project
                    ORDER BY latest_wait_id DESC
                    LIMIT ?
                 ) grouped
                 JOIN journal_entries e ON e.id = grouped.latest_wait_id
                ORDER BY e.id DESC`;
  const args = hasProject ? [params.kind, params.ref, params.project ?? null, limit] : [params.kind, params.ref, limit];
  const rows = db.prepare(sql).all(...args) as WaitRow[];
  if (rows.length === 0) {
    return [];
  }
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  const subscribers: OpenWaitSubscriber[] = [];
  for (const row of rows) {
    if (params.project !== undefined && row.project !== params.project) {
      continue;
    }
    const candidate = toSubscriber(row);
    if (!candidate) {
      continue;
    }
    if (params.excludeSessionKey && candidate.sessionKey === params.excludeSessionKey) {
      continue;
    }
    if (
      params.maxAgeMs !== undefined &&
      params.nowMs !== undefined &&
      Number.isFinite(params.nowMs) &&
      params.nowMs - candidate.at >= params.maxAgeMs
    ) {
      continue;
    }
    // Still the task's latest entry, by any writer: a later update or close supersedes this wait.
    if (latestOf(candidate.taskId, candidate.project)?.id !== candidate.entryId) {
      continue;
    }
    subscribers.push(candidate);
  }
  return subscribers;
}

/**
 * One wait entry by primary key, returned only when it is still an open
 * `waiting` or `blocked` entry and still its task's latest entry. Used by the
 * `journal-wait` durable wake producer before firing or re-arming a `time` wait.
 */
export function readOpenWaitByEntryId(db: DatabaseSync, entryId: number): OpenWaitSubscriber | null {
  if (!Number.isSafeInteger(entryId) || entryId <= 0) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT id, at, session_key, task_id, project, status, note, headline, wait_kind, wait_ref
         FROM journal_entries
        WHERE id = ? AND runtime = 0`,
    )
    .get(entryId) as WaitRow | undefined;
  if (!row) {
    return null;
  }
  const candidate = toSubscriber(row);
  if (!candidate) {
    return null;
  }
  const latestOf = createTaskLatestReader(db, { kind: null, minScale: null, minUrgency: null, untilMs: null });
  return latestOf(candidate.taskId, candidate.project)?.id === candidate.entryId ? candidate : null;
}

const TASK_END_SCALES = JOURNAL_SCALES.slice(JOURNAL_SCALES.indexOf("task"));

/**
 * The status of the non-runtime entry at task scale or above immediately
 * preceding `beforeId` for `(taskId, project)`, or null when none exists.
 * Ignores `step` rows (whose completion is progress within a task, matching
 * `task-status.ts`) so a preceding `step` completion cannot mask a real task
 * completion. Uses `idx_journal_entries_task`.
 */
export function previousTaskStatusBefore(
  db: DatabaseSync,
  params: { taskId: string; project: string | null; beforeId: number },
): JournalStatus | null {
  const row = db
    .prepare(
      `SELECT status
         FROM journal_entries INDEXED BY idx_journal_entries_task
        WHERE task_id = ? AND project IS ? AND runtime = 0 AND id < ?
          AND scale IN (${TASK_END_SCALES.map(() => "?").join(", ")})
        ORDER BY id DESC
        LIMIT 1`,
    )
    .get(params.taskId, params.project, params.beforeId, ...TASK_END_SCALES) as { status: string } | undefined;
  // The table's CHECK constrains `status` to the six JournalStatus values.
  return (row?.status as JournalStatus | undefined) ?? null;
}
