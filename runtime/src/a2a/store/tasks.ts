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
 * events does not walk a task backwards. An update carrying NO sequence is
 * ordered by nothing at all -- a poll's answer and a replayed old event look
 * identical -- so it may not move a task out of a TERMINAL state. `completed`
 * at sequence 10 followed by an unsequenced `working` used to walk the task
 * back to running and invite a reconnect to re-run finished work; an
 * unsequenced update to a task that is still live is the newest thing anyone
 * knows about it and is applied as before.
 *
 * A TASK BELONGS TO THE CONVERSATION THAT FIRST CLAIMED IT. The key is
 * `<grantId>:<peerTaskId>`, and a peer reusing one task id across two of its
 * own conversations under one grant would otherwise have the second
 * conversation's updates land on the first conversation's row -- and under an
 * export grant those are two chats of one published agent, so the state of one
 * customer's work would be reported into another's. No statement here ever
 * re-points a row, and the row a caller gets back names the conversation that
 * owns it, so a caller handed somebody else's task can see that it was.
 */

import { runEasyDbWrite } from "../../easy-db/database.js";
import { a2aTaskKey } from "../conversation/correlation.js";
import { type A2aPublicTaskState, TERMINAL_A2A_TASK_STATES } from "../conversation/task-state.js";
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
/** `?, ?, ?, ?` for the terminal states, so the SQL holds no second copy of the list. */
const terminalPlaceholders = TERMINAL_A2A_TASK_STATES.map(() => "?").join(", ");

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
         -- The row stays where it is: never re-pointed at another conversation,
         -- and never updated by one that does not own it.
         WHERE a2a_tasks.context_key = excluded.context_key
           AND (
             -- A sequenced update advances the mark, or is a replay and is dropped.
             (excluded.last_seq IS NOT NULL AND (a2a_tasks.last_seq IS NULL OR excluded.last_seq > a2a_tasks.last_seq))
             -- An unsequenced one is ordered by nothing, so it may not move a
             -- finished task. The COALESCE above was added to stop it erasing
             -- the mark; this stops it stepping over what that mark was
             -- protecting, which is the same defect one column along.
             OR (excluded.last_seq IS NULL AND a2a_tasks.state NOT IN (${terminalPlaceholders}))
           )`,
      )
      .run(
        taskKey,
        params.contextKey,
        params.grantId,
        params.peerTaskId,
        params.state,
        params.seq ?? null,
        now,
        now,
        ...TERMINAL_A2A_TASK_STATES,
      ),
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
 *
 * The returned row is the STORED one, so a caller that reused a task id across
 * two of its conversations gets back the conversation that owns it rather than
 * the one it asked about. Compare `contextKey` before acting on it.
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
export async function markA2aTaskCancelRequested(params: {
  taskKey: string;
  /**
   * The conversation this request is ABOUT. The third write in this file to
   * carry the clause, and it was the one B2 did not list: `cancelTask` stamps
   * this from a task id the PEER chose, so without it a host naming one of the
   * importer's own task ids writes to a row of the importer's own conversation.
   * Nothing reads the column on a client-role row today, which is exactly why
   * it was invisible; the handler refuses that call outright now (B1) and this
   * is the same rule written where the row is.
   */
  contextKey: string;
  now?: () => number;
}): Promise<A2aTask | null> {
  const at = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_tasks
            SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
          WHERE task_key = ? AND context_key = ?`,
      )
      .run(at, at, params.taskKey, params.contextKey),
  );
  return getA2aTask(params.taskKey);
}

/**
 * Say, once, who asked for this exchange and where its chat is being told about it.
 *
 * WRITE-ONCE, AND THAT IS NOT A CONVENIENCE. The two facts belong to the
 * message that opened the task: the key its delivery notices are keyed on, and
 * the device that pressed send. A second write would re-point a live exchange's
 * notice sequence at a different message and hand a different device the right
 * to stop it, which is precisely the confusion the columns exist to remove. On
 * this path a task carries exactly one message anyway -- the importer sends no
 * task id, so the host mints a fresh one per message -- so the guard is belt
 * and braces rather than arbitration.
 *
 * CALLED FROM THE STREAM, NOT FROM ITS `.then`. The row appears on the peer's
 * FIRST frame (a task frame, which `absorbA2aInboundEvent` records), and the
 * window this is for is a restart DURING the host's turn. Stamping at the end
 * of the send would leave exactly that window with a row and nothing to say
 * about it.
 */
export async function stampA2aTaskOrigin(params: {
  taskKey: string;
  /**
   * The conversation this stamp is ABOUT, which is not the same question as
   * which row the key names. See the clause below.
   */
  contextKey: string;
  /** The key `noteA2aDeliveryState` writes this exchange's notices under. */
  sendIdempotencyKey: string;
  requesterDeviceId?: string;
  requesterConnId?: string;
  now?: () => number;
}): Promise<A2aTask | null> {
  const at = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      // AND THE ROW HAS TO BE THIS CONVERSATION'S. `recordA2aTaskState` next
      // door has carried that clause from the start and says why: a row is
      // never updated by a conversation that does not own it. These two
      // statements were written without it, and the key is chosen by the PEER,
      // so a host answering a send in chat A with a task id it minted for chat
      // B would stamp A's notice key and A's requesting device onto B's row --
      // which puts A's delivery notices in B's chat and hands A's device the
      // right to stop B's turn. Found by the independent review of C1b (B2).
      //
      // The comment is HERE rather than inside the SQL because a backtick in a
      // template literal closes it: naming `recordA2aTaskState` in a SQL
      // comment cost this file a parse and the whole suite a run, which is the
      // same trap that took the schema file down on 2026-09-19.
      .prepare(
        `UPDATE a2a_tasks
            SET send_idempotency_key = ?, requester_device_id = ?, requester_conn_id = ?, updated_at = ?
          WHERE task_key = ? AND context_key = ? AND send_idempotency_key IS NULL`,
      )
      .run(
        params.sendIdempotencyKey,
        params.requesterDeviceId ?? null,
        params.requesterConnId ?? null,
        at,
        params.taskKey,
        params.contextKey,
      ),
  );
  return getA2aTask(params.taskKey);
}

/**
 * Remember where in the chat this task's answer begins.
 *
 * THE HOSTING SIDE'S HALF, and the reason a reconnect can stop reading the
 * conversation's tail. The live stream takes a mark when the message is
 * admitted and keeps it in its own closure; a reconnect has only a task id, so
 * it read back `REPLY_TAIL_ENTRY_LIMIT` rows and replayed every earlier
 * exchange in the conversation along with this one. The mark on the row is the
 * same question, asked durably.
 *
 * LATEST WINS, unlike the origin stamp above. A peer may put a second message
 * on a task it already has, and the answer a reconnect is owed is the latest
 * turn's; keeping the first mark would make every later reconnect replay from
 * the start of the task.
 */
export async function recordA2aTaskReplyMark(params: {
  taskKey: string;
  /** The conversation the mark was taken IN. The clause below is why. */
  contextKey: string;
  replyMark: string;
  now?: () => number;
}): Promise<A2aTask | null> {
  const at = (params.now ?? Date.now)();
  await runEasyDbWrite(() =>
    db()
      .prepare(
        // THE SAME CLAUSE, AND HERE IT IS REACHABLE BY A PEER WITH NO
        // PRECONDITIONS. `deliver()` honours `message.taskId` after nothing but
        // a key-grammar check and resolves the conversation from
        // `message.contextId` separately, so a peer holding two hosted
        // conversations under one grant sends `contextId: A, taskId: <B's id>`
        // and overwrites B's mark with one taken in A's chat. B's next
        // reconnect then fails to find it, resynchronises and replays B's
        // tail -- exactly the behaviour K5 exists to remove, on demand and for
        // free. The harm is inside that peer's own two conversations, so it is
        // not a leak; it is K5's guarantee made peer-revocable (B2).
        "UPDATE a2a_tasks SET reply_mark = ?, updated_at = ? WHERE task_key = ? AND context_key = ?",
      )
      .run(params.replyMark, at, params.taskKey, params.contextKey),
  );
  return getA2aTask(params.taskKey);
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
