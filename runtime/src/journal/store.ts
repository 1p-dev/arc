import type { DatabaseSync } from "node:sqlite";
import type { ArcRole } from "../sessions/session-role.js";
import { getJournalDb, runJournalDbWrite } from "./database.js";
import type { JournalCursor, JournalKind, JournalScale, JournalStatus, JournalUrgency, JournalWait } from "./fields.js";
import { deleteJournalBatch, type JournalPruneBatchParams, type JournalPruneBatchResult } from "./prune-batch.js";
import { readJournalPage, type JournalPage, type JournalReadParams } from "./read-page.js";
import { findJournalReplay, inWriteTransaction, insertJournalEntry, latestRuntimeStatusOf } from "./write-entry.js";

/**
 * The arc journal's rows in journal.db (`./database.ts`, schema in
 * `player-one-db/journal-schema.ts`).
 *
 * Writes go through the write slot (`runJournalDbWrite`): each is one
 * `BEGIN IMMEDIATE` holding the entry and its file rows (`write-entry.ts`),
 * retried on a busy lock by awaiting rather than by SQLite's busy wait, which
 * would hold the event loop. Reads take no write lock (`read-page.ts`).
 */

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
  /** The entry's short human line; absent or null when it has none. */
  headline?: string | null;
  /** What a waiting or blocked status waits on (`fields.ts`); absent or null when it names nothing. */
  waitsOn?: JournalWait | null;
};

export type JournalStoreDeps = {
  db: () => DatabaseSync;
  write: <T>(run: () => T) => Promise<T>;
};

const defaultDeps: JournalStoreDeps = { db: getJournalDb, write: (run) => runJournalDbWrite(run) };

export type JournalStore = {
  append(entry: NewJournalEntry): Promise<{ id: number; at: number; duplicate: boolean }>;
  /**
   * The runtime's own task row (`lifecycle-events.ts`), written only when
   * `onlyAfter` passes the status of the session's latest runtime row (null
   * when it has none), read in the same transaction. True when written.
   */
  appendRuntime(entry: NewJournalEntry, onlyAfter: (previous: JournalStatus | null) => boolean): Promise<boolean>;
  readPage(params: JournalReadParams): JournalPage;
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
  /** The row a write of `entry` would replay (`write-entry.ts`), read with no write lock; null when it would be new. */
  findReplay?(entry: Pick<NewJournalEntry, "sessionKey" | "idemKey" | "at">): { id: number; at: number } | null;
};

export function createJournalStore(deps: JournalStoreDeps = defaultDeps): JournalStore {
  return {
    append(entry) {
      return deps.write(() => inWriteTransaction(deps.db(), (db) => insertJournalEntry(db, entry)));
    },

    appendRuntime(entry, onlyAfter) {
      return deps.write(() =>
        inWriteTransaction(deps.db(), (db) => {
          // Read and written under the one lock, so two events of one session
          // persisted out of order still see each other.
          if (!onlyAfter(latestRuntimeStatusOf(db, entry.sessionKey))) {
            return false;
          }
          insertJournalEntry(db, { ...entry, runtime: true });
          return true;
        }),
      );
    },

    readPage(params) {
      return readJournalPage(deps.db(), params);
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

    findReplay(entry) {
      return findJournalReplay(deps.db(), entry);
    },
  };
}
