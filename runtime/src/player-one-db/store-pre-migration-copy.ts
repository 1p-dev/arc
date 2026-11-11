// The copy a store takes before it migrates its own file: journal.db,
// sessions.db, vault.db, phone-lines.db, providers.db and routing.db.
//
// The copy, its name, the three kept and the first copy kept are
// `pre-migration-copy.ts`, the same as for 1p.db. This module is what each of
// those stores adds to its open: how its file records the schema it is at, and
// one call between opening the file and migrating it.
//
// A store that cannot take the copy does not migrate. The call throws
// `PreMigrationCopyError` before anything has written to the file, and the
// store's own open handles that as it handles any open that fails: the
// providers, routing, phone lines and sessions stores fail open and say so in
// their one open-failure line, the journal reports itself unavailable, and the
// vault's constructor throws to its caller. Only 1p.db stops the gateway's boot:
// the others were built to let it carry on without them, and still do.
//
// `vault.db` is copied as it is. Its secret versions are encrypted column by
// column under a key kept elsewhere, so a page-level copy holds the same
// ciphertext and nothing is decrypted; the copy is mode 600 like the file.

import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  copyDatabaseBeforeMigration,
  copyIsDue,
  PRE_MIGRATION_COPY_DIRNAME,
  PreMigrationCopyError,
} from "./pre-migration-copy.js";

/** The schema number a file records, or null when it records none yet (a new file). NaN when it cannot be read. */
export type StoredSchemaReader = (db: DatabaseSync) => number | null;

/** `PRAGMA user_version`, the journal's. Zero is a file nothing has stamped. */
export const readUserVersionSchema: StoredSchemaReader = (db) => {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number | bigint };
  const version = Number(row.user_version);
  return version === 0 ? null : version;
};

/**
 * The `schema_version` row of a store's settings table, where five of the six
 * keep it: `sessions_meta`, `phone_lines_settings`, `providers_settings` and
 * `routing_settings` hold it as JSON in `value_json`, and `vault_metadata` as a
 * string in `value`. Both read as a number through `JSON.parse`.
 *
 * No table is a new file: the store creates it as the first act of its
 * migration, after this has been asked. A table with no row is a file an
 * interrupted or earlier build left, and is read as schema 0, so it is copied.
 */
export function readSettingsSchema(table: string, column: "value_json" | "value"): StoredSchemaReader {
  return (db) => {
    const found = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (found === undefined) {
      return null;
    }
    const row = db.prepare(`SELECT ${column} AS recorded FROM ${table} WHERE key = 'schema_version'`).get() as
      | { recorded: string | number | bigint | null }
      | undefined;
    if (row === undefined || row.recorded === null) {
      return 0;
    }
    try {
      return Number(JSON.parse(String(row.recorded)));
    } catch {
      return Number.NaN;
    }
  };
}

export interface StoreCopyParams {
  /** The store's connection to `file`, opened and not yet written to: no pragma that writes, no schema. */
  db: DatabaseSync;
  /** The database file; `:memory:` is never copied. */
  file: string;
  /** The schema number this build migrates the store to. */
  codeVersion: number;
  readStoredVersion: StoredSchemaReader;
}

/**
 * How long a file whose copy failed is refused without a new attempt. The
 * journal and the vault open again on every call that needs them, and a
 * failed attempt can be a long one (a copy that runs out of space at its end),
 * each stopping the event loop for as long as it takes.
 */
export const STORE_COPY_RETRY_AFTER_MS = 60_000;

const recentFailures = new Map<string, { error: PreMigrationCopyError; retryAt: number }>();

/**
 * Copies the store's file when it records a schema below `codeVersion`, and
 * only then. Call it once the file is open and before the pragma that switches
 * it to WAL, which writes to a file that is not in WAL yet, and before
 * `migrate`. Throws `PreMigrationCopyError` when a copy is due and cannot be
 * made, and again, without trying, for `STORE_COPY_RETRY_AFTER_MS`; the caller
 * closes its connection and does not migrate.
 *
 * The copy goes into the `config-backups` folder beside the file, which for
 * every one of these stores is the state directory's, the one the
 * protected-path policy and the backup census name. Beside the file, so that a
 * store opened on another state directory's file never copies into this one's
 * folder and pushes out the copies kept there.
 */
export function copyStoreBeforeMigration(params: StoreCopyParams): void {
  const { db, file, codeVersion, readStoredVersion } = params;
  if (file === ":memory:") {
    return;
  }
  const storedVersion = readStoredVersion(db);
  if (!copyIsDue(storedVersion, codeVersion)) {
    return;
  }
  const key = path.resolve(file);
  const refused = recentFailures.get(key);
  if (refused && Date.now() < refused.retryAt) {
    throw refused.error;
  }
  try {
    copyDatabaseBeforeMigration({
      databasePath: file,
      backupsDir: path.join(path.dirname(key), PRE_MIGRATION_COPY_DIRNAME),
      storedVersion,
      codeVersion,
    });
    recentFailures.delete(key);
  } catch (error) {
    if (error instanceof PreMigrationCopyError) {
      recentFailures.set(key, { error, retryAt: Date.now() + STORE_COPY_RETRY_AFTER_MS });
    }
    throw error;
  }
}
