import type { DatabaseSync } from "node:sqlite";
import type { ArcRole } from "../sessions/session-role.js";
import { getJournalDb, runJournalDbWrite } from "./database.js";
import type { JournalCursor, JournalKind, JournalScale, JournalStatus, JournalUrgency } from "./fields.js";
import { deleteJournalBatch, type JournalPruneBatchParams, type JournalPruneBatchResult } from "./prune-batch.js";
import { journalFileName } from "./query-plan.js";
import { readJournalPage, type JournalPage, type JournalReadParams } from "./read-page.js";

/**
 * The arc journal's rows in journal.db (`./database.ts`, schema in
 * `player-one-db/journal-schema.ts`).
 *
 * Writes go through the write slot (`runJournalDbWrite`): each is one
 * `BEGIN IMMEDIATE` holding the entry and its file rows, retried on a busy
 * lock by awaiting rather than by SQLite's busy wait, which would hold the
 * event loop. Reads take no write lock (`read-page.ts`).
 */

/**
 * How long a write with the same duplicate key counts as a replay of the row it
 * matches. A replay (a reconnect, a retried call) comes within seconds; the
 * same note minutes later ("still waiting on X", which the plan asks a waiting
 * manager to write) is said again and is stored again, even when a provider
 * reuses its call ids (re-review of lane C, finding 2).
 */
export const JOURNAL_REPLAY_WINDOW_MS = 60_000;

export type NewJournalEntry = {
  at: number;
  who: string;
  sessionKey: string;
  managerKey: string | null;
  rootKey: string;
  kind: JournalKind;
  scale: JournalScale;
  urgency: JournalUrgency;
  status: JournalStatus;
  taskId: string | null;
  note: string;
  files: readonly string[];
  /** Makes a repeated write land once per session; null when the writer has none. */
  idemKey: string | null;
  /** The writer's role and the set of team ids the entry belongs to (`identity.ts`). */
  role: ArcRole | null;
  teams: readonly string[];
  /** The arc the writer belongs to (`identity.ts`); null outside one. */
  arc: string | null;
  /** The project the writer's session is filed under (`identity.ts`). */
  project: string;
  /** The runtime's own task row (`lifecycle-events.ts`), which reads leave out unless asked; false for every writer else. */
  runtime: boolean;
};

export type JournalStoreDeps = {
  db: () => DatabaseSync;
  write: <T>(run: () => T) => Promise<T>;
};

const defaultDeps: JournalStoreDeps = { db: getJournalDb, write: (run) => runJournalDbWrite(run) };

export type JournalStore = {
  append(entry: NewJournalEntry): Promise<{ id: number; at: number; duplicate: boolean }>;
  readPage(params: JournalReadParams): JournalPage;
  /** The status of the session's latest runtime row, or null when it has none: a read, no write lock. */
  latestRuntimeStatus(sessionKey: string): JournalStatus | null;
  /** Delete up to `batch` of the entries older than the boundary, oldest first (`prune-batch.ts`); their file rows go with them. */
  pruneBatch(params: JournalPruneBatchParams): Promise<JournalPruneBatchResult>;
  /**
   * The oldest of the newest `maxEntries` entries when the journal holds more
   * than that, else null: one walk of the time index, `maxEntries` deep, with
   * no write lock.
   */
  capBoundary(maxEntries: number): JournalCursor | null;
  /** Hand up to `pages` free pages back to the file system; returns how many were free before. */
  reclaim(pages: number): Promise<number>;
  /** Pages on the free list now: a read, no write lock. */
  freePages(): number;
};

export function createJournalStore(deps: JournalStoreDeps = defaultDeps): JournalStore {
  return {
    append(entry) {
      return deps.write(() => {
        const db = deps.db();
        // Outside the try: a BEGIN that fails busy has opened nothing, and the
        // slot must see that busy error to retry it.
        db.exec("BEGIN IMMEDIATE");
        try {
          if (entry.idemKey !== null) {
            const existing = db
              .prepare("SELECT id, at FROM journal_entries WHERE session_key = ? AND idem_key = ?")
              .get(entry.sessionKey, entry.idemKey) as { id: number; at: number } | undefined;
            if (existing && Math.abs(entry.at - existing.at) < JOURNAL_REPLAY_WINDOW_MS) {
              db.exec("COMMIT");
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
                  kind, scale, urgency, arc, project, runtime)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            );
          const id = Number(inserted.lastInsertRowid);
          const file = db.prepare("INSERT INTO journal_files (entry_id, at, path, name) VALUES (?, ?, ?, ?)");
          for (const path of entry.files) {
            file.run(id, entry.at, path, journalFileName(path));
          }
          db.exec("COMMIT");
          return { id, at: entry.at, duplicate: false };
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
    },

    readPage(params) {
      return readJournalPage(deps.db(), params);
    },

    latestRuntimeStatus(sessionKey) {
      const row = deps
        .db()
        .prepare(
          `SELECT status FROM journal_entries INDEXED BY idx_journal_entries_session
            WHERE session_key = ? AND runtime = 1 ORDER BY at DESC, id DESC LIMIT 1`,
        )
        .get(sessionKey) as { status: string } | undefined;
      // The table's CHECK holds the status to the six.
      return (row?.status as JournalStatus | undefined) ?? null;
    },

    capBoundary(maxEntries) {
      const rows = deps
        .db()
        .prepare(
          `SELECT at, id FROM journal_entries INDEXED BY idx_journal_entries_at
            ORDER BY at DESC, id DESC LIMIT 2 OFFSET ?`,
        )
        .all(Math.max(0, Math.floor(maxEntries) - 1)) as Array<{ at: number; id: number }>;
      return rows.length === 2 ? { at: rows[0].at, id: rows[0].id } : null;
    },

    pruneBatch(params) {
      return deps.write(() => deleteJournalBatch(deps.db(), params));
    },

    reclaim(pages) {
      return deps.write(() => {
        const db = deps.db();
        const free = Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
        if (free > 0) {
          // One bounded step: incremental_vacuum moves at most `pages` pages.
          db.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
        }
        return free;
      });
    },

    freePages() {
      return Number((deps.db().prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
    },
  };
}
