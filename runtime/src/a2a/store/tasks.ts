/**
 * Task rows: the units of remote work inside one conversation.
 *
 * One responsibility: what this instance last knew about a peer's task, and
 * enough of it to reconnect without duplicating execution or replaying a
 * transcript. A conversation has many tasks and outlives all of them
 * (`docs/conversations.md`), so nothing here touches the conversation row.
 *
 * WE NEVER ASK THE PEER WHETHER A CONTEXT IS STILL LIVE. A peer restarted at the
 * same URL keeps its address and loses every task: a known task id then fails
 * cleanly, but continuing by context id SUCCEEDS on a new and empty task, so the
 * peer's agreement is not evidence ({07}, measured). These rows are Easy's own
 * record and the reconnect reads them first.
 *
 * `recordA2aTaskState` is ordered by `lastSeq`: an update whose sequence is not
 * newer than the stored one is dropped, which is how a resubscribe that replays
 * events does not walk a task backwards.
 */

import { runEasyDbWrite } from "../../easy-db/database.js";
import { a2aTaskKey } from "../conversation/correlation.js";
import type { A2aPublicTaskState } from "../conversation/task-state.js";
import { db, type Row, rowToTask } from "./rows.js";
import type { A2aTask } from "./types.js";

export function getA2aTask(taskKey: string): A2aTask | null {
  const row = db().prepare("SELECT * FROM a2a_tasks WHERE task_key = ?").get(taskKey) as Row | undefined;
  return row ? rowToTask(row) : null;
}

/** One task inside an authorized relationship. A bare task id cannot ask this. */
export function findA2aTask(params: { grantId: string; peerTaskId: string }): A2aTask | null {
  return getA2aTask(a2aTaskKey(params.grantId, params.peerTaskId));
}

/** Every task in one conversation, oldest touch first. */
export function listA2aTasksForContext(contextKey: string): A2aTask[] {
  const rows = db()
    .prepare("SELECT * FROM a2a_tasks WHERE context_key = ? ORDER BY updated_at ASC")
    .all(contextKey) as Row[];
  return rows.map(rowToTask);
}

export type RecordA2aTaskStateParams = {
  contextKey: string;
  grantId: string;
  peerTaskId: string;
  state: A2aPublicTaskState;
  /** Transport ordering. An update at or below the stored mark is ignored. */
  seq?: number;
  now?: () => number;
};

/**
 * Record what a task's state now is.
 *
 * Insert-or-advance: the row appears on first sight and afterwards only moves
 * forward. The `seq` guard is in the SQL rather than in a read-then-write, so two
 * events arriving together cannot both win.
 */
export async function recordA2aTaskState(params: RecordA2aTaskStateParams): Promise<A2aTask> {
  const now = (params.now ?? Date.now)();
  const taskKey = a2aTaskKey(params.grantId, params.peerTaskId);
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_tasks (task_key, context_key, grant_id, peer_task_id, state, last_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_key) DO UPDATE SET
           state = excluded.state,
           -- COALESCE, not assignment: an update that carries no sequence must
           -- not erase the high-water mark a sequenced one established, or the
           -- next replayed event walks the task backwards unopposed.
           last_seq = COALESCE(excluded.last_seq, a2a_tasks.last_seq),
           updated_at = excluded.updated_at
         WHERE excluded.last_seq IS NULL
            OR a2a_tasks.last_seq IS NULL
            OR excluded.last_seq > a2a_tasks.last_seq`,
      )
      .run(taskKey, params.contextKey, params.grantId, params.peerTaskId, params.state, params.seq ?? null, now, now),
  );
  const stored = getA2aTask(taskKey);
  if (!stored) {
    throw new Error(`a2a task ${taskKey} could not be recorded`);
  }
  return stored;
}

/**
 * Make sure a task row exists, without saying anything about its state.
 *
 * For the caller that has learned a task EXISTS from something that is not a
 * statement about it: a message arriving on a task is evidence of the task and
 * no evidence at all that it is working. `recordA2aTaskState` would overwrite a
 * terminal state with the initial one, which is how a completed task quietly
 * goes back to running and a reconnect re-runs finished work.
 */
export async function touchA2aTask(params: {
  contextKey: string;
  grantId: string;
  peerTaskId: string;
  /** Only used when the row is created. An existing row keeps its own. */
  initialState?: A2aPublicTaskState;
  now?: () => number;
}): Promise<A2aTask> {
  const now = (params.now ?? Date.now)();
  const taskKey = a2aTaskKey(params.grantId, params.peerTaskId);
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_tasks (task_key, context_key, grant_id, peer_task_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_key) DO NOTHING`,
      )
      .run(taskKey, params.contextKey, params.grantId, params.peerTaskId, params.initialState ?? "working", now, now),
  );
  const stored = getA2aTask(taskKey);
  if (!stored) {
    throw new Error(`a2a task ${taskKey} could not be recorded`);
  }
  return stored;
}

/**
 * Note that a cancellation was asked for.
 *
 * A separate column from `state` because `docs/conversations.md` is explicit
 * that a requested cancellation is not a terminal success: the two facts
 * disagree until the peer answers, and a late completion or a refused
 * cancellation has to stay visible.
 */
export async function markA2aTaskCancelRequested(taskKey: string, now: () => number = Date.now): Promise<A2aTask | null> {
  const at = now();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        "UPDATE a2a_tasks SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ? WHERE task_key = ?",
      )
      .run(at, at, taskKey),
  );
  return getA2aTask(taskKey);
}

/**
 * Bind a task to the local job task it is doing the work for.
 *
 * Section 05's seam, here rather than there because the column belongs to this
 * row. Idempotent and write-once: re-binding a task to a second job would let a
 * lost acknowledgement be reconciled against the wrong claim.
 */
export async function bindA2aTaskToLocalJob(params: {
  taskKey: string;
  localJobId: string;
  now?: () => number;
}): Promise<A2aTask | null> {
  const at = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      .prepare("UPDATE a2a_tasks SET local_job_id = ?, updated_at = ? WHERE task_key = ? AND local_job_id IS NULL")
      .run(params.localJobId, at, params.taskKey),
  );
  return getA2aTask(params.taskKey);
}
