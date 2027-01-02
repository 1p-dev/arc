// The boot step of a full restore: put the staged instance part in place
// before any store opens.
//
// A full restore applies its entities live, stages the `instance` part beside
// each root, writes `state/.restore/pending.json` and restarts the runtime
// (apply-instance.ts, restore-restart.ts). The runtime entry calls
// `applyPendingRestore` before it reads the config, so nothing holds the files
// this replaces. It moves the staged files and database snapshots into place,
// merges the staged config keys into the live config (never `agents.list`,
// which the agent applier wrote, and never an instance-bound path), inserts the
// row dumps into `1p.db` and `orchestration.db` by the columns both schemas
// share, clears the markers of every migration introduced after the archive's
// runtime version so the runner re-checks them against the restored data, and
// deletes the journal.
//
// Before it touches anything, each step is checked against the census again
// (restore-census.ts): a move lands only on a path the `instance` owner
// carries, a database replacement only on a snapshot entry, a row dump only in
// a carried table, a config merge only of carried keys. The applier checked the
// bundle already; this holds any journal to the same rule. No move passes
// through a link inside a root.
//
// Every step is safe to repeat, so a crash part-way is finished by the next
// boot: a move checks both ends, a config merge gives the same result twice,
// and each row dump is inserted in one transaction that also records the step
// as done. A step that fails for good is reported, never retried forever: the
// step is skipped, the rest still apply, the journal is still retired and the
// outcome says what went wrong. A boot step that threw on every boot would take
// the tenant down in a crash loop.
//
// Light on purpose: without a journal it costs one `existsSync`. Everything
// heavier is imported only when there is a restore to finish.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", step 5; "Versions").

import { createReadStream, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { MEMORY_SPACES_TABLE, admitRestoredMemorySpaceRow } from "../memory-space-registry/restore.js";
import { STARTER_CHATS_PREFS_KEY } from "../ui-prefs/starter-chats.js";
import {
  PENDING_RESTORE_JOURNAL_PATH,
  restoreStagingDir,
  type PendingRestoreJournal,
  type PendingRestoreStep,
  type RowDumpDatabase,
} from "./full-contracts.js";
import {
  RESTORE_DIRNAME,
  assertNoSymlinkBelow,
  mkdirParentUnderRoot,
  resolveRestoreRoots,
  resolveUnderRoot,
  rootDir,
  writeFileDurably,
  type RestoreRootDirs,
} from "./restore-roots.js";
import { admitRestoredContactChannelRow, admitRestoredContactRow } from "./restored-contact-rows.js";
import { archiveVersionProblems } from "./version-gate.js";

/** Where the boot step leaves its outcome for the after-boot reconcile, relative to the state root. */
export const RESTORE_OUTCOME_PATH = `${RESTORE_DIRNAME}/outcome.json`;
/** Where a refused journal is kept for inspection, relative to the state root. */
export const REFUSED_JOURNAL_PATH = `${RESTORE_DIRNAME}/pending.refused.json`;
/** The table, in each database the boot step writes, that records which row-dump steps are done. Dropped when the restore finishes. */
export const RESTORE_PROGRESS_TABLE = "backup_restore_progress";

/** Why the boot step refused a journal without applying it. */
export type PendingRestoreRefusal = "invalid_journal" | "runtime_changed" | "too_new" | "too_old";

/** What the boot step did, for the after-boot reconcile (restore-reconcile.ts). */
export interface PendingRestoreOutcome {
  v: 1;
  importId: string;
  exportId: string;
  /** True when every step applied. */
  ok: boolean;
  /** Set when the journal was refused and nothing was applied. */
  refused: PendingRestoreRefusal | null;
  /** Plain detail of a refusal. */
  detail: string | null;
  /** Steps that failed and were skipped, by index, with the reason. */
  failedSteps: Array<{ index: number; kind: PendingRestoreStep["kind"]; error: string }>;
  /** Migrations whose markers were cleared, to be re-checked on this boot. */
  clearedMigrations: string[];
  finishedAt: string;
}

/** A tiny logger, so the boot step logs before the runtime's logging is set up. */
export interface BootRestoreLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

/** Options, all defaulted; tests point the roots and databases at temp files and inject a crash. */
export interface ApplyPendingRestoreOptions {
  roots?: RestoreRootDirs;
  runtimeVersion?: string;
  /** The oldest release a registered migration was introduced in (migrations/index.ts). */
  oldestMigrationRelease?: () => Promise<string | null>;
  /** Merges staged config keys into the live config file (default: the shared config transaction). */
  mergeConfig?: (staged: Record<string, unknown>, keys: readonly string[]) => Promise<void>;
  /** The connection a row dump or the marker clearing writes through (default: the stores' own). */
  openDatabase?: (database: RowDumpDatabase) => Promise<DatabaseSync>;
  /** Clears the markers of migrations introduced after a release (default: the runner's). */
  clearMarkers?: (db: DatabaseSync, release: string) => Promise<string[]>;
  /** Clears and re-runs `orchestration.db` one-time migrations introduced after a release. */
  clearOrchestrationMarkers?: (db: DatabaseSync, release: string) => Promise<string[]>;
  /** Called after each step; a test throws here to stand in for a crash. */
  afterStep?: (index: number, step: PendingRestoreStep) => void;
  now?: () => Date;
  log?: BootRestoreLogger;
}

const consoleLogger: BootRestoreLogger = {
  info: (message) => console.log(`[backup-restore] ${message}`),
  warn: (message) => console.warn(`[backup-restore] ${message}`),
};

function isJournal(value: unknown): value is PendingRestoreJournal {
  if (!value || typeof value !== "object") {
    return false;
  }
  const journal = value as Partial<PendingRestoreJournal>;
  return (
    journal.v === 1 &&
    typeof journal.importId === "string" &&
    typeof journal.exportId === "string" &&
    typeof journal.sourceRuntimeVersion === "string" &&
    typeof journal.targetRuntimeVersion === "string" &&
    Array.isArray(journal.steps)
  );
}

function donePath(importId: string): string {
  return `${RESTORE_DIRNAME}/${importId}.done`;
}

/**
 * Finishes a full restore staged before the restart, if there is one. Never
 * throws: whatever happens is in the returned outcome, which is also written
 * for the after-boot reconcile. Null when there was no journal, or when the
 * boot step stopped part-way and left the journal for the next boot.
 */
export async function applyPendingRestore(
  options: ApplyPendingRestoreOptions = {},
): Promise<PendingRestoreOutcome | null> {
  const roots = options.roots ?? resolveRestoreRoots();
  const journalPath = resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH);
  if (!existsSync(journalPath)) {
    return null;
  }
  const log = options.log ?? consoleLogger;
  try {
    return await finishPendingRestore(journalPath, roots, options, log);
  } catch (error) {
    // Nothing may take the boot down. A step's own failure is caught per step
    // above, so what lands here is the machinery itself failing (a full disk,
    // say). The journal stays: every step is safe to repeat, and the next boot
    // picks up where this one stopped, exactly as after a crash.
    log.warn(`restore boot step stopped part-way; the next boot finishes it: ${String(error)}`);
    return null;
  }
}

async function finishPendingRestore(
  journalPath: string,
  roots: RestoreRootDirs,
  options: ApplyPendingRestoreOptions,
  log: BootRestoreLogger,
): Promise<PendingRestoreOutcome> {
  const now = options.now ?? (() => new Date());
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(journalPath, "utf-8"));
  } catch {
    parsed = null;
  }
  if (!isJournal(parsed)) {
    return await refuse(
      journalPath,
      roots,
      null,
      "invalid_journal",
      "The pending restore could not be read.",
      now,
      log,
    );
  }
  const journal = parsed;
  const databases = new Map<RowDumpDatabase, DatabaseSync>();
  const database = async (name: RowDumpDatabase): Promise<DatabaseSync> => {
    let db = databases.get(name);
    if (!db) {
      db = await (options.openDatabase ?? defaultOpenDatabase)(name);
      databases.set(name, db);
    }
    return db;
  };
  const doneMarker = resolveUnderRoot(roots.state, donePath(journal.importId));
  if (existsSync(doneMarker)) {
    // Every step already ran; only the tidy-up was cut short.
    const outcome = JSON.parse(readFileSync(doneMarker, "utf-8")) as PendingRestoreOutcome;
    await dropProgressTables(database, log);
    return await retire(journal, journalPath, doneMarker, outcome, roots);
  }

  const runtimeVersion = options.runtimeVersion ?? (await import("../version.js")).VERSION;
  if (journal.targetRuntimeVersion !== runtimeVersion) {
    return await refuse(
      journalPath,
      roots,
      journal,
      "runtime_changed",
      `The restore was staged by Arc ${journal.targetRuntimeVersion}, but this is ${runtimeVersion}.`,
      now,
      log,
    );
  }
  const oldest = await (options.oldestMigrationRelease ?? defaultOldestMigrationRelease)();
  const versionProblems = await archiveVersionProblems({
    sourceRuntimeVersion: journal.sourceRuntimeVersion,
    runtimeVersion,
    oldestMigrationRelease: oldest,
  });
  if (versionProblems.includes("too_new")) {
    return await refuse(
      journalPath,
      roots,
      journal,
      "too_new",
      `This backup is from Arc ${journal.sourceRuntimeVersion}, newer than this instance's ${runtimeVersion}.`,
      now,
      log,
    );
  }
  if (versionProblems.includes("too_old")) {
    return await refuse(
      journalPath,
      roots,
      journal,
      "too_old",
      `This backup is from Arc ${journal.sourceRuntimeVersion}, older than the oldest upgrade this instance still carries (${oldest}).`,
      now,
      log,
    );
  }

  log.info(`finishing restore ${journal.importId}: ${journal.steps.length} step(s)`);
  const outcome: PendingRestoreOutcome = {
    v: 1,
    importId: journal.importId,
    exportId: journal.exportId,
    ok: true,
    refused: null,
    detail: null,
    failedSteps: [],
    clearedMigrations: [],
    finishedAt: "",
  };
  await clearTargetStarterChatsBeforeReplay(journal, roots, database, log);
  for (const [index, step] of journal.steps.entries()) {
    try {
      await runStep(journal, index, step, roots, options, database, outcome);
    } catch (error) {
      outcome.ok = false;
      outcome.failedSteps.push({
        index,
        kind: step.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      log.warn(`restore step ${index} (${step.kind}) failed and was skipped: ${String(error)}`);
    }
    options.afterStep?.(index, step);
  }
  outcome.finishedAt = now().toISOString();
  // Recorded before any tidy-up, and it carries the outcome: a boot cut short
  // from here on only tidies up and reports what this boot found.
  writeFileDurably(doneMarker, `${JSON.stringify(outcome)}\n`);
  await dropProgressTables(database, log);
  return await retire(journal, journalPath, doneMarker, outcome, roots);
}

async function retire(
  journal: PendingRestoreJournal,
  journalPath: string,
  doneMarker: string,
  outcome: PendingRestoreOutcome,
  roots: RestoreRootDirs,
): Promise<PendingRestoreOutcome> {
  removeStaging(journal.importId, roots);
  writeFileDurably(resolveUnderRoot(roots.state, RESTORE_OUTCOME_PATH), `${JSON.stringify(outcome, null, 2)}\n`);
  rmSync(journalPath, { force: true });
  rmSync(doneMarker, { force: true });
  return outcome;
}

async function refuse(
  journalPath: string,
  roots: RestoreRootDirs,
  journal: PendingRestoreJournal | null,
  refused: PendingRestoreRefusal,
  detail: string,
  now: () => Date,
  log: BootRestoreLogger,
): Promise<PendingRestoreOutcome> {
  log.warn(`restore refused (${refused}): ${detail}`);
  const outcome: PendingRestoreOutcome = {
    v: 1,
    importId: journal?.importId ?? "",
    exportId: journal?.exportId ?? "",
    ok: false,
    refused,
    detail,
    failedSteps: [],
    clearedMigrations: [],
    finishedAt: now().toISOString(),
  };
  // Kept for inspection, out of the way of the next boot; the staged copies
  // go, because they can be gigabytes on a volume sized for the restore.
  renameSync(journalPath, resolveUnderRoot(roots.state, REFUSED_JOURNAL_PATH));
  if (journal) {
    removeStaging(journal.importId, roots);
  }
  writeFileDurably(resolveUnderRoot(roots.state, RESTORE_OUTCOME_PATH), `${JSON.stringify(outcome, null, 2)}\n`);
  return outcome;
}

function removeStaging(importId: string, roots: RestoreRootDirs): void {
  const stagingRel = restoreStagingDir(importId);
  for (const dir of new Set([roots.state, roots.home])) {
    const abs = resolveUnderRoot(dir, stagingRel);
    assertNoSymlinkBelow(dir, abs);
    rmSync(abs, { recursive: true, force: true });
  }
}

async function runStep(
  journal: PendingRestoreJournal,
  index: number,
  step: PendingRestoreStep,
  roots: RestoreRootDirs,
  options: ApplyPendingRestoreOptions,
  database: (name: RowDumpDatabase) => Promise<DatabaseSync>,
  outcome: PendingRestoreOutcome,
): Promise<void> {
  const { assertJournalStepAllowed } = await import("./restore-census.js");
  assertJournalStepAllowed(step, roots);
  const stagingRel = restoreStagingDir(journal.importId);
  const assertStaged = (from: string): void => {
    // path-comparison-allow: two root-relative strings from this restore's own journal (resolveUnderRoot then refuses traversal); no second spelling of a root.
    if (from !== stagingRel && !from.startsWith(`${stagingRel}/`)) {
      throw new Error(`step source is outside this restore's staging: ${from}`);
    }
  };
  switch (step.kind) {
    case "moveFile":
    case "replaceDatabase": {
      assertStaged(step.from);
      const dir = rootDir(step.root, roots);
      const staleSiblings =
        step.kind === "moveFile" && step.root === "home" && step.to === "agents/default/agent/auth-profiles.json"
          ? [resolveUnderRoot(dir, "agents/default/agent/auth-profiles.arc.json")]
          : [];
      moveIntoPlace(
        dir,
        resolveUnderRoot(dir, step.from),
        resolveUnderRoot(dir, step.to),
        step.kind === "replaceDatabase",
        staleSiblings,
      );
      return;
    }
    case "mergeConfig": {
      assertStaged(step.from);
      const stagedPath = resolveUnderRoot(roots.state, step.from);
      assertNoSymlinkBelow(roots.state, stagedPath);
      if (!existsSync(stagedPath)) {
        throw new Error("the staged config is missing");
      }
      const staged = JSON.parse(readFileSync(stagedPath, "utf-8")) as Record<string, unknown>;
      await (options.mergeConfig ?? defaultMergeConfig)(staged, step.keys);
      return;
    }
    case "insertRows": {
      assertStaged(step.from);
      const dumpPath = resolveUnderRoot(roots.state, step.from);
      assertNoSymlinkBelow(roots.state, dumpPath);
      const db = await database(step.database);
      // An owner that admits rows one by one reads the instance's own spaces from orchestration.db too.
      const orchestration = Object.hasOwn(RESTORED_ROW_ADMISSION, step.table)
        ? await database("orchestration.db")
        : null;
      await insertRowDump(db, journal.importId, index, step.table, dumpPath, { orchestration });
      return;
    }
    case "clearMigrationMarkers": {
      const errors: unknown[] = [];
      try {
        const db = await database("1p.db");
        const playerOneCleared = await (options.clearMarkers ?? defaultClearMarkers)(db, step.introducedAfter);
        outcome.clearedMigrations.push(...playerOneCleared);
      } catch (error) {
        errors.push(error);
      }
      try {
        const orchestrationDb = await database("orchestration.db");
        const orchestrationCleared = await (options.clearOrchestrationMarkers ?? defaultClearOrchestrationMarkers)(
          orchestrationDb,
          step.introducedAfter,
        );
        outcome.clearedMigrations.push(...orchestrationCleared);
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new Error(errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "));
      }
      return;
    }
  }
}

/**
 * Moves a staged file into place. Checks both ends, so a repeat after a crash
 * is a no-op: the source gone and the destination present means it already
 * moved. A database replacement also removes the destination's WAL, shared
 * memory and rollback journal, which belong to the file being replaced and
 * would otherwise be replayed onto the restored snapshot. Neither end may pass
 * through a link below the root `dir`.
 */
export function moveIntoPlace(
  dir: string,
  from: string,
  to: string,
  database: boolean,
  staleSiblings: readonly string[] = [],
): void {
  assertNoSymlinkBelow(dir, from);
  assertNoSymlinkBelow(dir, to);
  for (const sibling of staleSiblings) {
    assertNoSymlinkBelow(dir, sibling);
  }
  if (!existsSync(from)) {
    if (existsSync(to)) {
      return;
    }
    throw new Error("the staged file is missing and nothing is in place");
  }
  mkdirParentUnderRoot(dir, to);
  if (database) {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${to}${suffix}`, { force: true });
    }
  }
  for (const sibling of staleSiblings) {
    rmSync(sibling, { force: true });
  }
  renameSync(from, to);
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return `"${name}"`;
}

/** One dumped value as SQLite takes it: the dump writes a BLOB as `{ "$base64": ... }`. */
export function toSqlValue(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (
    typeof value === "object" &&
    Object.keys(value).length === 1 &&
    typeof (value as { $base64?: unknown }).$base64 === "string"
  ) {
    return new Uint8Array(Buffer.from((value as { $base64: string }).$base64, "base64"));
  }
  return JSON.stringify(value);
}

/** The other database a row's owner may read while it admits a row. */
export type RowAdmissionContext = { orchestration?: DatabaseSync | null };

/**
 * The tables whose dumped rows their owner admits one by one before the
 * restore writes them, each answering the row to write or null to leave it
 * out. The registry of memory spaces takes only connected rows that name none
 * of the instance's own spaces, never live and never with an index made here
 * (`memory-space-registry/restore.ts`). Contacts and their channels are only
 * those in no list (`restored-contact-rows.ts`).
 */
const RESTORED_ROW_ADMISSION: Readonly<
  Record<
    string,
    (db: DatabaseSync, row: Record<string, unknown>, context: RowAdmissionContext) => Record<string, unknown> | null
  >
> = {
  [MEMORY_SPACES_TABLE]: (db, row, context) => admitRestoredMemorySpaceRow(db, row, context.orchestration),
  contacts: admitRestoredContactRow,
  contact_channels: admitRestoredContactChannelRow,
};

/**
 * Inserts one table's row dump by the columns the dump and this schema share,
 * in one transaction that also records the step as done, so a repeat after a
 * crash inserts nothing twice. A row whose key exists is replaced: the target
 * is fresh, so what it holds there is a boot default the source's row
 * supersedes. An AUTOINCREMENT key is left for the target to assign, because
 * such rows are history whose ids mean nothing across instances and would
 * otherwise overwrite the target's own.
 */
export async function insertRowDump(
  db: DatabaseSync,
  importId: string,
  stepIndex: number,
  table: string,
  dumpPath: string,
  context: RowAdmissionContext = {},
): Promise<{ inserted: number; skipped: boolean }> {
  ensureProgressTable(db);
  const done = db
    .prepare(`SELECT 1 FROM ${RESTORE_PROGRESS_TABLE} WHERE importId = ? AND step = ?`)
    .get(importId, stepIndex);
  if (done) {
    return { inserted: 0, skipped: true };
  }
  const tableIdent = quoteIdent(table);
  const columns = db.prepare(`PRAGMA table_info(${tableIdent})`).all() as Array<{ name: string; pk: number }>;
  const markDone = db.prepare(`INSERT INTO ${RESTORE_PROGRESS_TABLE} (importId, step, doneAt) VALUES (?, ?, ?)`);
  if (columns.length === 0) {
    // A table this schema no longer has: nothing to insert into.
    markDone.run(importId, stepIndex, Date.now());
    return { inserted: 0, skipped: true };
  }
  const tableSql =
    (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as { sql?: string })
      ?.sql ?? "";
  const autoKey = /\bAUTOINCREMENT\b/i.test(tableSql) ? columns.find((column) => column.pk > 0)?.name : undefined;
  const targetColumns = new Set(columns.map((column) => column.name).filter((name) => name !== autoKey));

  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  let inserted = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("PRAGMA defer_foreign_keys = ON");
    const lines = createInterface({ input: createReadStream(dumpPath, { encoding: "utf-8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const parsed = JSON.parse(line) as Record<string, unknown>;
      // A table whose rows an owner reads as hostile before any is written.
      const admit = RESTORED_ROW_ADMISSION[table];
      const row = admit ? admit(db, parsed, context) : parsed;
      if (!row) {
        continue;
      }
      const shared = Object.keys(row).filter((column) => targetColumns.has(column));
      if (shared.length === 0) {
        continue;
      }
      const key = shared.join("\u0000");
      let statement = statements.get(key);
      if (!statement) {
        statement = db.prepare(
          `INSERT OR REPLACE INTO ${tableIdent} (${shared.map(quoteIdent).join(", ")}) VALUES (${shared.map(() => "?").join(", ")})`,
        );
        statements.set(key, statement);
      }
      statement.run(...shared.map((column) => toSqlValue(row[column])));
      inserted++;
    }
    markDone.run(importId, stepIndex, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Already rolled back.
    }
    throw error;
  }
  return { inserted, skipped: false };
}

const STARTER_CHATS_CLEAR_STEP = -1;

function ensureProgressTable(db: DatabaseSync): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${RESTORE_PROGRESS_TABLE} (
       importId TEXT NOT NULL,
       step     INTEGER NOT NULL,
       doneAt   INTEGER NOT NULL,
       PRIMARY KEY (importId, step)
     )`,
  );
}

async function hasAllowedJournalStep(journal: PendingRestoreJournal, roots: RestoreRootDirs): Promise<boolean> {
  if (journal.steps.length === 0) {
    return true;
  }
  const { assertJournalStepAllowed } = await import("./restore-census.js");
  return journal.steps.some((step) => {
    try {
      assertJournalStepAllowed(step, roots);
      return true;
    } catch {
      return false;
    }
  });
}

/** Clears target starter-chat state once per full restore before row replay (crash-safe via progress table). */
async function clearTargetStarterChatsBeforeReplay(
  journal: PendingRestoreJournal,
  roots: RestoreRootDirs,
  database: (name: RowDumpDatabase) => Promise<DatabaseSync>,
  log: BootRestoreLogger,
): Promise<void> {
  if (!(await hasAllowedJournalStep(journal, roots))) {
    return;
  }
  try {
    const db = await database("1p.db");
    ensureProgressTable(db);
    const uiPrefsSteps = journal.steps.flatMap((step, index) =>
      step.kind === "insertRows" && step.database === "1p.db" && step.table === "ui_preferences" ? [index] : [],
    );
    const checkDone = db.prepare(`SELECT 1 FROM ${RESTORE_PROGRESS_TABLE} WHERE importId = ? AND step = ?`);
    if ([STARTER_CHATS_CLEAR_STEP, ...uiPrefsSteps].some((step) => checkDone.get(journal.importId, step))) {
      return;
    }
    const columns = db.prepare(`PRAGMA table_info("ui_preferences")`).all() as Array<{ name: string }>;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (columns.some((column) => column.name === "key")) {
        db.prepare("DELETE FROM ui_preferences WHERE key = ?").run(STARTER_CHATS_PREFS_KEY);
      }
      db.prepare(`INSERT INTO ${RESTORE_PROGRESS_TABLE} (importId, step, doneAt) VALUES (?, ?, ?)`).run(
        journal.importId,
        STARTER_CHATS_CLEAR_STEP,
        Date.now(),
      );
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  } catch (error) {
    log.warn(`could not clear target starter-chat state before restore: ${String(error)}`);
  }
}

/** Drops the progress table from both databases; only ever after the done marker, so no step can run twice. */
async function dropProgressTables(
  database: (name: RowDumpDatabase) => Promise<DatabaseSync>,
  log: BootRestoreLogger,
): Promise<void> {
  for (const name of ["1p.db", "orchestration.db"] as const) {
    try {
      (await database(name)).exec(`DROP TABLE IF EXISTS ${RESTORE_PROGRESS_TABLE}`);
    } catch (error) {
      log.warn(`could not drop the restore progress table in ${name}: ${String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Defaults, loaded only when a journal exists
// ---------------------------------------------------------------------------

async function defaultOldestMigrationRelease(): Promise<string | null> {
  const { oldestRegisteredMigrationRelease } = await import("../migrations/index.js");
  return oldestRegisteredMigrationRelease();
}

async function defaultOpenDatabase(database: RowDumpDatabase): Promise<DatabaseSync> {
  // The stores' own connections: opening them brings each schema up to date,
  // so the dump is inserted into the shape this build reads. Neither file is
  // replaced by a restore, so keeping these handles open into the boot is safe.
  if (database === "1p.db") {
    const { getPlayerOneDb } = await import("../player-one-db/database.js");
    return getPlayerOneDb();
  }
  const { getOrchestrationDb } = await import("../player-one-db/orchestration-store.js");
  return getOrchestrationDb();
}

async function defaultClearMarkers(db: DatabaseSync, release: string): Promise<string[]> {
  const { clearPlayerOneMigrationMarkersIntroducedAfter } = await import("../migrations/index.js");
  return clearPlayerOneMigrationMarkersIntroducedAfter(db, release);
}

async function defaultClearOrchestrationMarkers(db: DatabaseSync, release: string): Promise<string[]> {
  const { reapplyOrchestrationMigrationsIntroducedAfter } = await import("../player-one-db/orchestration-schema.js");
  return reapplyOrchestrationMigrationsIntroducedAfter(db, release);
}

async function defaultMergeConfig(staged: Record<string, unknown>, keys: readonly string[]): Promise<void> {
  const { mutateConfigFile } = await import("../config/mutate.js");
  const { mergeStagedConfigKeys } = await import("./restore-config-merge.js");
  await mutateConfigFile(
    (config) => {
      mergeStagedConfigKeys(config, staged, keys);
    },
    { label: "backup-restore" },
  );
}
