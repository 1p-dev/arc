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
// A table an older build made may still carry include_tool_details: unread since 2026-11-16, when copies stopped
// holding tool steps, and left in place (the copy was not yet released, so nothing migrates).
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
  ensureShareReadonlyFollowColumns(db);
}

/**
 * Live or Copy and who may open it (Frank, 2026-11-15), added after the table
 * first shipped, so each is a PRAGMA-guarded ALTER that leaves every copy as
 * it was (a snapshot, open to anyone with the link). `taken_json` keeps what
 * the snapshot in place was taken with, so a Copy can hold a changed setting
 * until Update copy applies it (`sharing/readonly/retake-rule.ts`). The files
 * (Frank, 2026-11-16): `offered_json` is the files the snapshot in place
 * offers, by id and name, for the dialog's list, and `excluded_json` the ids
 * the operator does not share, read at each request like who may open it. A
 * table an older build made keeps `include_files` and `files_json`, unread
 * (the files were not yet released, so nothing migrates).
 */
function ensureShareReadonlyFollowColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare("PRAGMA table_info(share_readonly_copies)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  const add = (name: string, ddl: string) => {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE share_readonly_copies ADD COLUMN ${ddl}`);
    }
  };
  add("live", "live INTEGER NOT NULL DEFAULT 0 CHECK (live IN (0, 1))");
  add("access", "access TEXT NOT NULL DEFAULT 'anyone' CHECK (access IN ('anyone', 'signed_in'))");
  // The reader-facing settings the snapshot in place was taken with, as JSON; NULL on a copy from
  // before this column, whose snapshot was taken with the row's own settings.
  add("taken_json", "taken_json TEXT CHECK (taken_json IS NULL OR json_valid(taken_json))");
  // The files the snapshot offers, as a JSON array of { id, name }; NULL before the first take that kept it.
  add("offered_json", "offered_json TEXT CHECK (offered_json IS NULL OR json_valid(offered_json))");
  // The ids of the offered files the operator does not share, as a JSON array; NULL is none.
  add("excluded_json", "excluded_json TEXT CHECK (excluded_json IS NULL OR json_valid(excluded_json))");
}

/** The table `ensureShareReadonlyTable` creates, for the census and the migration test. */
export const SHARE_READONLY_TABLE_NAME = "share_readonly_copies";
