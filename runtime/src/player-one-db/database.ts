import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  copyDatabaseBeforeMigration,
  PRE_MIGRATION_COPY_DIRNAME,
  PreMigrationCopyError,
} from "./pre-migration-copy.js";
import { migratePlayerOneDb, PLAYER_ONE_DB_SCHEMA_VERSION, readStoredPlayerOneDbSchemaVersion } from "./schema.js";
import { runSqliteWrite } from "./write-slot.js";

let database: DatabaseSync | null = null;
let databasePathOverride: string | null = null;
/** Why this process may not open 1p.db: the copy before a migration failed. Cleared when the store is closed. */
let preMigrationCopyFailure: PreMigrationCopyError | null = null;

export const PLAYER_ONE_DB_FILENAME = "1p.db";

/**
 * The database's name before the rename to Player One. The one old name the
 * runtime still knows: before the first open, an `easy.db` beside a missing
 * `1p.db` is renamed to `1p.db` (with its WAL and shared-memory files), so a
 * host the one-time conversion missed boots on its own data rather than on an
 * empty database. It is never opened or read under this name.
 */
export const LEGACY_DB_FILENAME = "easy.db";

const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

/**
 * Rename a legacy `easy.db` beside `file` to `file`, only when `file` is the
 * canonical `1p.db`, the legacy file exists and `file` does not. The sidecars
 * move first and the database last, so an interrupted rename is finished by
 * the next boot rather than leaving a database without its write-ahead log.
 */
export function adoptLegacyDbFile(file: string): boolean {
  if (path.basename(file) !== PLAYER_ONE_DB_FILENAME) {
    return false;
  }
  const legacy = path.join(path.dirname(file), LEGACY_DB_FILENAME);
  if (fs.existsSync(file) || !fs.existsSync(legacy)) {
    return false;
  }
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    if (fs.existsSync(`${legacy}${suffix}`) && !fs.existsSync(`${file}${suffix}`)) {
      fs.renameSync(`${legacy}${suffix}`, `${file}${suffix}`);
    }
  }
  fs.renameSync(legacy, file);
  return true;
}

export function resolvePlayerOneDbPath(): string {
  if (databasePathOverride) {
    return databasePathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), PLAYER_ONE_DB_FILENAME);
}

/**
 * 1p.db about to be migrated is copied first, here, because the first open is
 * where the migration runs and the first open is synchronous (see
 * `pre-migration-copy.ts`). A copy that cannot be made leaves the database
 * closed and unchanged for the rest of the process: every later open throws
 * the same error without trying again, so one cause is reported once and a
 * caller that swallows it cannot get a half-open store on the next call.
 */
function copyBeforeMigration(file: string, db: DatabaseSync): void {
  try {
    copyDatabaseBeforeMigration({
      databasePath: file,
      backupsDir: path.join(resolveStateDir(), PRE_MIGRATION_COPY_DIRNAME),
      storedVersion: readStoredPlayerOneDbSchemaVersion(db),
      codeVersion: PLAYER_ONE_DB_SCHEMA_VERSION,
    });
  } catch (error) {
    if (error instanceof PreMigrationCopyError) {
      preMigrationCopyFailure = error;
    }
    throw error;
  }
}

export function getPlayerOneDb(): DatabaseSync {
  if (database) {
    return database;
  }
  if (preMigrationCopyFailure) {
    throw preMigrationCopyFailure;
  }
  const file = resolvePlayerOneDbPath();
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    adoptLegacyDbFile(file);
  }
  const sqlite = requireNodeSqlite();
  const opened = new sqlite.DatabaseSync(file);
  if (file !== ":memory:") {
    // Before the pragmas as well as before the schema: setting `journal_mode`
    // writes to a file that is not in WAL yet, and a refusal that says "not
    // changed" has to be true of the file.
    try {
      copyBeforeMigration(file, opened);
    } catch (error) {
      opened.close();
      throw error;
    }
  }
  database = opened;
  database.exec("PRAGMA journal_mode = WAL;");
  // As journal.db, sessions.db and orchestration.db: in WAL mode NORMAL cannot
  // corrupt the file, and a commit no longer waits on an fsync on the event
  // loop. With FULL, every commit (the history index's catch-up runs one a
  // second) stopped the gateway for as long as a busy disk took to sync: mai's
  // event loop was caught in the ext4 journal's commit wait while blocked for
  // seconds at 1% CPU (2026-11-20). A power cut may lose the last few commits.
  database.exec("PRAGMA synchronous = NORMAL;");
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(`PRAGMA busy_timeout = ${PLAYER_ONE_DB_BUSY_TIMEOUT_MS};`);
  migratePlayerOneDb(database);
  return database;
}

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before giving up. It is the floor for every synchronous writer
 * that cannot reach `runPlayerOneDbWrite`, and it is a blocking wait: SQLite spins
 * it on the event-loop thread, so a contended statement stops the process for
 * as long as it lasts. See `write-slot.ts` for what that measured, and why an
 * `async` caller should not pay it.
 */
export const PLAYER_ONE_DB_BUSY_TIMEOUT_MS = 5_000;

/**
 * Run a write against `1p.db` without parking the event loop on a competing
 * writer's lock.
 *
 * `run` is retried after a busy failure, so it must take the write lock as its
 * first act (`BEGIN IMMEDIATE`, or a single statement) and must not have
 * written anything by the time it can fail busy.
 */
export function runPlayerOneDbWrite<T>(run: () => T, opts?: { budgetMs?: number }): Promise<T> {
  return runSqliteWrite({
    db: getPlayerOneDb(),
    busyTimeoutMs: PLAYER_ONE_DB_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run,
  });
}

export function closePlayerOneDb(): void {
  try {
    database?.close();
  } catch {
    // Already closed.
  }
  database = null;
  preMigrationCopyFailure = null;
}

/** Test-only path override. Passing null restores the normal state-dir path. */
export function setPlayerOneDbPathForTests(file: string | null): void {
  closePlayerOneDb();
  databasePathOverride = file;
}
