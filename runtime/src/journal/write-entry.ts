import type { DatabaseSync } from "node:sqlite";
import type { JournalStatus } from "./fields.js";
import { journalFileName } from "./query-plan.js";
import type { NewJournalEntry } from "./store.js";

/**
 * One journal write's statements, run inside the transaction its caller in
 * `store.ts` holds on the write slot.
 */

/**
 * How long a write with the same duplicate key counts as a replay of the row it
 * matches. A replay (a reconnect, a retried call) comes within seconds; the
 * same note minutes later ("still waiting on X", which the plan asks a waiting
 * manager to write) is said again and is stored again, even when a provider
 * reuses its call ids (re-review of lane C, finding 2).
 */
export const JOURNAL_REPLAY_WINDOW_MS = 60_000;

/** Run `work` in one `BEGIN IMMEDIATE`: committed when it returns, rolled back when it throws. */
export function inWriteTransaction<T>(db: DatabaseSync, work: (db: DatabaseSync) => T): T {
  // Outside the try: a BEGIN that fails busy has opened nothing, and the
  // slot must see that busy error to retry it.
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** The row a write with this entry's duplicate key replays, if one was written within the replay window; else null. */
export function findJournalReplay(
  db: DatabaseSync,
  entry: Pick<NewJournalEntry, "sessionKey" | "idemKey" | "at">,
): { id: number; at: number } | null {
  if (entry.idemKey === null) {
    return null;
  }
  const existing = db
    .prepare("SELECT id, at FROM journal_entries WHERE session_key = ? AND idem_key = ?")
    .get(entry.sessionKey, entry.idemKey) as { id: number; at: number } | undefined;
  return existing && Math.abs(entry.at - existing.at) < JOURNAL_REPLAY_WINDOW_MS ? existing : null;
}

/** The entry and its file rows, or the row it replays. */
export function insertJournalEntry(
  db: DatabaseSync,
  entry: NewJournalEntry,
): { id: number; at: number; duplicate: boolean } {
  if (entry.idemKey !== null) {
    const existing = db
      .prepare("SELECT id, at FROM journal_entries WHERE session_key = ? AND idem_key = ?")
      .get(entry.sessionKey, entry.idemKey) as { id: number; at: number } | undefined;
    if (existing && Math.abs(entry.at - existing.at) < JOURNAL_REPLAY_WINDOW_MS) {
      return { id: existing.id, at: existing.at, duplicate: true };
    }
    if (existing) {
      // The same key and the same entry, but minutes on: a status said
      // again, not a replay. The old row keeps its place and gives up
      // the key; the new one takes it.
      db.prepare("UPDATE journal_entries SET idem_key = NULL WHERE id = ?").run(existing.id);
    }
  }
  const inserted = db
    .prepare(
      `INSERT INTO journal_entries
         (at, who, session_key, manager_key, root_key, status, task_id, note, idem_key, role, teams,
          kind, scale, urgency, arc, project, runtime, headline, wait_kind, wait_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.at,
      entry.who,
      entry.sessionKey,
      entry.managerKey,
      entry.rootKey,
      entry.status,
      entry.taskId,
      entry.note,
      entry.idemKey,
      entry.role,
      // Its team rows follow from this, by trigger (journal-schema.ts).
      entry.teams.length > 0 ? JSON.stringify(entry.teams) : null,
      entry.kind,
      entry.scale,
      entry.urgency,
      entry.arc,
      entry.project,
      entry.runtime ? 1 : 0,
      entry.headline ?? null,
      entry.waitsOn?.kind ?? null,
      entry.waitsOn?.ref ?? null,
    );
  const id = Number(inserted.lastInsertRowid);
  const file = db.prepare("INSERT INTO journal_files (entry_id, at, path, name) VALUES (?, ?, ?, ?)");
  for (const path of entry.files) {
    file.run(id, entry.at, path, journalFileName(path));
  }
  return { id, at: entry.at, duplicate: false };
}

/** The status of the session's last runtime row, by the order of writing; null when it has none. */
export function latestRuntimeStatusOf(db: DatabaseSync, sessionKey: string): JournalStatus | null {
  const row = db
    .prepare(
      `SELECT status FROM journal_entries INDEXED BY idx_journal_entries_runtime
        WHERE session_key = ? AND runtime = 1 ORDER BY id DESC LIMIT 1`,
    )
    .get(sessionKey) as { status: string } | undefined;
  // The table's CHECK holds the status to the six.
  return (row?.status as JournalStatus | undefined) ?? null;
}
