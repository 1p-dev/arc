import type { DatabaseSync } from "node:sqlite";

/**
 * The read-only copies' own table in 1p.db: a copy of a chat that anyone with
 * its link can read (the Share dialog's "Share a read-only copy").
 *
 * A table of its own, not a `shares` row: `shares.kind` is fixed by a CHECK
 * that SQLite cannot widen without rebuilding the table and every child that
 * references it, and a copy has no roster, documents or requests to hang off
 * one. The sharing service reads it beside the share rows and answers it as a
 * share of kind `readonly`.
 *
 * The row holds the copy's settings, its link digest and generation (the token
 * is never stored, as for every share link) and its counters. The snapshot
 * itself is files under the state dir (`sharing/readonly/<local id>/`), apart
 * from the chat's transcript; ending a copy deletes both the row and the files.
 *
 * Every CHECK is in the CREATE because SQLite cannot add one by ALTER; a later
 * column is a PRAGMA-guarded ALTER in this module. Called on every boot from
 * `migratePlayerOneDb`, right after the share kinds' tables.
 */
export function ensureShareReadonlyTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS share_readonly_copies (
      local_id             TEXT PRIMARY KEY,
      session_key          TEXT NOT NULL,
      agent_id             TEXT NOT NULL,
      name                 TEXT NOT NULL,
      state                TEXT NOT NULL CHECK (state IN ('active', 'ended', 'expired')),
      link_digest          TEXT UNIQUE,
      link_generation      INTEGER NOT NULL DEFAULT 0 CHECK (link_generation >= 0),
      link_rotated_at      INTEGER,
      expires_at           INTEGER,
      include_tool_details INTEGER NOT NULL DEFAULT 0 CHECK (include_tool_details IN (0, 1)),
      operator_label       TEXT NOT NULL DEFAULT 'name' CHECK (operator_label IN ('name', 'operator')),
      snapshot_at          INTEGER,
      snapshot_messages    INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_messages >= 0),
      views                INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
      last_viewed_at       INTEGER,
      rev                  INTEGER NOT NULL DEFAULT 0,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_share_readonly_session ON share_readonly_copies(session_key, state);
    CREATE INDEX IF NOT EXISTS idx_share_readonly_expiry ON share_readonly_copies(expires_at) WHERE expires_at IS NOT NULL;
  `);
}

/** The table `ensureShareReadonlyTable` creates, for the census and the migration test. */
export const SHARE_READONLY_TABLE_NAME = "share_readonly_copies";
