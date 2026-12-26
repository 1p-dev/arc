// A copy of a database, taken before its schema is migrated.
//
// Operator ruling, 2026-11-11: a release is not rolled back by running an
// older image, so a migration that goes wrong is recovered from a copy and
// from nothing else. A store therefore takes one before it applies a schema
// step, and a store that cannot take it does not migrate: a migration without
// a copy has no way back.
//
// The copy is taken where the migration is, in the store's first open, and so
// synchronously (`createSqliteSnapshotSync`): 1p.db is first opened while the
// gateway's modules are still loading (`sharing/files/install.ts` arms its
// wake timer from the store), before any boot step could await anything, and a
// CLI command that opens the store migrates it just the same. A step in the
// boot was tried first and took no copy on a real start, the migration having
// already run.
//
// The copy is consistent, checked and mode 600. It goes to the state
// directory's backups folder, which agents' file tools cannot reach
// (`infra/agent-protected-path.ts`) and a full backup leaves behind
// (`backup/census.ts`): a copy of 1p.db holds everything 1p.db does. It is
// written under a `.partial` name and renamed when it is whole, so a file with
// a copy's name is always a finished copy, and an interrupted one is replaced
// by the next attempt, or removed by the running gateway when none is due
// (`pre-migration-part-files.ts`).
//
// Named `<database>.pre-v<schema>-<UTC time>`: the schema number is the one the
// store is about to migrate TO, so `1p.db.pre-v60-...` is 1p.db as it was
// before schema 60. Three are kept: the newest, and of the others a schema's
// first copy before its later ones (`copiesToRemove`).
//
// 1p.db opens through `database.ts`. The stores that keep a file of their own
// (journal, sessions, vault, phone lines, providers, routing) take the same
// copy through `store-pre-migration-copy.ts`.

import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createSqliteSnapshotSync } from "./sqlite-snapshot.js";

const log = createSubsystemLogger("db");

/** How many copies of one database are kept; the others are removed after a new one is whole. */
export const PRE_MIGRATION_COPIES_KEPT = 3;

/**
 * The state directory's backups folder, where the gateway's config backups and
 * the migrations' safety copies already go. Protected and census-owned under
 * this name; `gateway/server.pre-migration-copy.test.ts` fails when either stops
 * holding.
 */
export const PRE_MIGRATION_COPY_DIRNAME = "config-backups";

/** The line a copy logs, once, at info. */
export const PRE_MIGRATION_COPY_EVENT = "db-pre-migration-copy";

/** Every database copied here. A store that starts taking copies joins them. */
export const PRE_MIGRATION_COPY_DATABASES = [
  "1p.db",
  "journal.db",
  "sessions.db",
  "vault.db",
  "phone-lines.db",
  "providers.db",
  "routing.db",
] as const;

/** What SQLite may leave beside a copy. */
const COPY_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** Where a copy is written until it is whole. */
function partPathOf(backupsDir: string, databaseName: string): string {
  return path.join(backupsDir, `${databaseName}.pre-migration.partial`);
}

/** Every path an unfinished copy can leave behind. A finished copy never has one of these names. */
export function preMigrationPartFiles(backupsDir: string): string[] {
  return PRE_MIGRATION_COPY_DATABASES.flatMap((name) =>
    ["", ...COPY_SIDECAR_SUFFIXES].map((suffix) => `${partPathOf(backupsDir, name)}${suffix}`),
  );
}

const STAMP_PATTERN = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;

export type PreMigrationCopyOutcome =
  /** `new`: no file, or a file that records no schema yet. `current`: nothing to migrate. */
  | { taken: false; reason: "new" | "current" }
  | { taken: true; path: string; bytes: number; from: number; to: number; removed: string[] };

/** The copy could not be taken, so the database was not migrated or opened. Stops the boot. */
export class PreMigrationCopyError extends Error {
  readonly databasePath: string;
  readonly copyPath: string;

  constructor(params: { databasePath: string; copyPath: string; to: number; cause: unknown }) {
    const cause = params.cause instanceof Error ? params.cause.message : String(params.cause);
    super(
      `${path.basename(params.databasePath)} was not migrated to schema ${params.to}: the copy taken first ` +
        `could not be made (${cause}). Database: ${params.databasePath}. Copy: ${params.copyPath}. ` +
        `The database has not been changed. Make the copy possible (free space, permissions) and start again.`,
      { cause: params.cause },
    );
    this.name = "PreMigrationCopyError";
    this.databasePath = params.databasePath;
    this.copyPath = params.copyPath;
  }
}

/** `2026-11-11T08:50:53.123Z` as a file name part: `2026-11-11T08-50-53-123Z`. Sorts as time. */
function stampOf(at: Date): string {
  return at.toISOString().replace(/[:.]/gu, "-");
}

export function preMigrationCopyName(databaseName: string, toVersion: number, at: Date): string {
  return `${databaseName}.pre-v${toVersion}-${stampOf(at)}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The finished copies of `databaseName` in `backupsDir`, oldest first. */
export function listPreMigrationCopies(backupsDir: string, databaseName: string): string[] {
  const pattern = new RegExp(`^${escapeRegExp(databaseName)}\\.pre-v\\d+-(${STAMP_PATTERN})$`, "u");
  let names: string[];
  try {
    names = fs.readdirSync(backupsDir);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const stamp = pattern.exec(name)?.[1];
      return stamp ? [{ name, stamp }] : [];
    })
    .toSorted((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.name.localeCompare(b.name)))
    .map((entry) => path.join(backupsDir, entry.name));
}

/**
 * The copy is of a database in WAL mode, so checking it, or anyone opening it
 * later to look, leaves an empty write-ahead log and its index beside it. They
 * go, with or without the copy.
 */
function removeCopyFiles(file: string, which: "sidecars" | "all"): void {
  for (const suffix of which === "all" ? ["", ...COPY_SIDECAR_SUFFIXES] : COPY_SIDECAR_SUFFIXES) {
    fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

/**
 * Which copies go, given all of them oldest first. Never the newest, the one
 * just taken. Of the rest, a schema's later copies go before any schema's
 * first. A migration that fails on every start is copied on every start, and
 * its steps commit one by one with the schema number written last, so every
 * copy after the first may hold a database the failed attempts already
 * changed. Only the first copy for a schema is sure to hold the database as
 * the older build left it, and "the newest three" would remove exactly that
 * one on the fourth start.
 */
function copiesToRemove(files: string[]): string[] {
  const excess = files.length - PRE_MIGRATION_COPIES_KEPT;
  if (excess <= 0) {
    return [];
  }
  const schemasSeen = new Set<string>();
  const firsts: string[] = [];
  const repeats: string[] = [];
  for (const file of files.slice(0, -1)) {
    const schema = /\.pre-v(\d+)-/u.exec(path.basename(file))?.[1] ?? "";
    (schemasSeen.has(schema) ? repeats : firsts).push(file);
    schemasSeen.add(schema);
  }
  return [...repeats, ...firsts].slice(0, excess);
}

/** Removes the copies past the three kept. A copy that cannot be removed is left and named in the log: the new copy exists either way. */
function removeOlderCopies(backupsDir: string, databaseName: string): string[] {
  const removed: string[] = [];
  for (const file of copiesToRemove(listPreMigrationCopies(backupsDir, databaseName))) {
    try {
      removeCopyFiles(file, "all");
      removed.push(file);
    } catch (error) {
      log.warn(
        `evt=db-pre-migration-copy-not-removed path=${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return removed;
}

/**
 * Whether a file recording `storedVersion` is to be copied before it migrates
 * to `codeVersion`: it records a number below it. Null is a new database. An
 * unreadable number is not "current": the migration is about to stamp over it.
 */
export function copyIsDue(storedVersion: number | null, codeVersion: number): boolean {
  return storedVersion !== null && !(Number.isFinite(storedVersion) && storedVersion >= codeVersion);
}

export interface PreMigrationCopyParams {
  databasePath: string;
  /** Where the copy goes; made when missing. */
  backupsDir: string;
  /** The schema number the file records, or null when it records none (a new database). NaN when unreadable. */
  storedVersion: number | null;
  /** The schema number this build migrates to. */
  codeVersion: number;
}

/**
 * Copies `databasePath` when its recorded schema is below `codeVersion`, and
 * only then. Throws `PreMigrationCopyError` when a copy is due and cannot be
 * made; the caller must not migrate. Synchronous: it stops the calling thread
 * for as long as the copy takes, which is what a first open may do and nothing
 * else may.
 */
export function copyDatabaseBeforeMigration(params: PreMigrationCopyParams): PreMigrationCopyOutcome {
  const { databasePath, backupsDir, storedVersion, codeVersion } = params;
  if (databasePath === ":memory:" || storedVersion === null) {
    return { taken: false, reason: "new" };
  }
  if (!copyIsDue(storedVersion, codeVersion)) {
    return { taken: false, reason: "current" };
  }
  const databaseName = path.basename(databasePath);
  const startedAt = performance.now();
  const copyPath = path.join(backupsDir, preMigrationCopyName(databaseName, codeVersion, new Date()));
  const partialPath = partPathOf(backupsDir, databaseName);
  let bytes: number;
  try {
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    removeCopyFiles(partialPath, "all");
    // Private from the first byte: the snapshot writes into this file and keeps
    // its mode, where a file it created itself would be readable by others
    // (umask) until the copy had been checked and made 600.
    fs.writeFileSync(partialPath, "", { mode: 0o600 });
    createSqliteSnapshotSync(databasePath, partialPath, {
      integrityErrorMessage: "the copy failed its integrity check",
    });
    removeCopyFiles(partialPath, "sidecars");
    fs.renameSync(partialPath, copyPath);
    bytes = fs.statSync(copyPath).size;
  } catch (error) {
    try {
      removeCopyFiles(partialPath, "all");
    } catch {
      // The failure to copy is the thing to report.
    }
    throw new PreMigrationCopyError({ databasePath, copyPath, to: codeVersion, cause: error });
  }
  const removed = removeOlderCopies(backupsDir, databaseName);
  // `ms` is how long the calling thread stood still: a store that opens lazily,
  // on the first call that needs it, takes its copy while the gateway serves.
  const ms = Math.round(performance.now() - startedAt);
  log.info(
    `evt=${PRE_MIGRATION_COPY_EVENT} db=${databaseName} from=${storedVersion} to=${codeVersion} path=${copyPath} bytes=${bytes} ms=${ms} removed=${removed.length}`,
  );
  return { taken: true, path: copyPath, bytes, from: storedVersion, to: codeVersion, removed };
}
