import type { DatabaseSync } from "node:sqlite";
import { getJournalDb } from "./database.js";
import type { JournalStatus } from "./fields.js";

/**
 * When a session last wrote to the journal, or null when it never has: one
 * probe of the session's own index (`idx_journal_entries_session`), no write
 * lock. The runtime's own task rows (`lifecycle-events.ts`) are left out, since
 * a session did not write those: this is the session's word, which is what the
 * coding harness heartbeat reads as a sign it is alive
 * (`gateway/harness-heartbeat.ts`).
 */
export function lastJournalEntryAt(sessionKey: string, db: DatabaseSync = getJournalDb()): number | null {
  const row = db
    .prepare(
      `SELECT at FROM journal_entries INDEXED BY idx_journal_entries_session
        WHERE session_key = ? AND runtime = 0 ORDER BY at DESC, id DESC LIMIT 1`,
    )
    .get(sessionKey) as { at: number } | undefined;
  return row ? row.at : null;
}

/**
 * A session's own newest journal entry (status, task and headline; never its note), on `taskId` when given, or
 * undefined when it wrote none: one seek of `idx_journal_entries_session`, or of `idx_journal_entries_task` for a
 * task, runtime rows left out. A coding harness's turn-end wake says with it where the harness stands
 * (`gateway/wait-wakes.ts`).
 */
export function latestOwnJournalEntry(
  sessionKey: string,
  db: DatabaseSync = getJournalDb(),
  taskId?: string,
): { status: JournalStatus; taskId: string | null; headline: string | null } | undefined {
  const row = (
    taskId
      ? db
          .prepare(
            `SELECT status, task_id, headline FROM journal_entries INDEXED BY idx_journal_entries_task
              WHERE task_id = ? AND session_key = ? AND runtime = 0 ORDER BY at DESC, id DESC LIMIT 1`,
          )
          .get(taskId, sessionKey)
      : db
          .prepare(
            `SELECT status, task_id, headline FROM journal_entries INDEXED BY idx_journal_entries_session
              WHERE session_key = ? AND runtime = 0 ORDER BY at DESC, id DESC LIMIT 1`,
          )
          .get(sessionKey)
  ) as { status: string; task_id: string | null; headline: string | null } | undefined;
  // The table's CHECK holds status to its values.
  return row ? { status: row.status as JournalStatus, taskId: row.task_id, headline: row.headline } : undefined;
}
