import type { DatabaseSync } from "node:sqlite";
import { getJournalDb } from "./database.js";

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
