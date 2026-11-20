/**
 * The conversion's steps. Each one is idempotent: run twice, or resumed after
 * a crash part way through, it finds its own work done and changes nothing.
 * In a dry run each one says what it would do and touches nothing.
 *
 * Data contents are not converted. The one exception is the three Fold path
 * columns (`rewriteFoldPaths`), which are compared as text and so cannot be
 * served by the old-path link. Everything else that stores an old
 * `/home/node/.openclaw/...` path resolves through that link.
 *
 * The decisions are the bare-metal host step's (scripts/rename-player-one/
 * host/host-step.sh): H1 for the config and database, H3 for the workspace
 * state directories, H11e for the skill caches. Where the host step left a
 * link under the old name, so does this.
 */

import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import JSON5 from "json5";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { LEGACY_CONFIG_FILENAMES, normalizeLegacyConfigHomePath } from "../../canon/legacy-names.js";
import {
  AGENTS_DIRNAME,
  isSamePath,
  isWithin,
  resolvePlayerOneConfigPath,
  WORKSPACE_STATE_DIRNAME,
} from "../../canon/paths.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { adoptLegacyDbFile, LEGACY_DB_FILENAME, PLAYER_ONE_DB_FILENAME } from "../../player-one-db/database.js";
import { resolveOrchestrationDbPath } from "../../player-one-db/orchestration-store-path.js";
import {
  type ConversionContext,
  type ConversionLogger,
  type ConversionRoots,
  displayPath,
  EASY_CONFIG_HOME_DIRNAME,
  EasyConversionRefusal,
  isRealDir,
  isRealFile,
  lstatOrNull,
  readDirEntries,
} from "./context.js";
import { conventionalWorkspaceRoots, realOldConfigFiles } from "./detect.js";

type SqliteModule = typeof import("node:sqlite");

/**
 * Run `use` on a connection and close it. A read-only connection to a WAL
 * database creates `-wal` and `-shm` files it cannot remove on close; the ones
 * it created are removed here, so a dry run leaves no trace.
 */
export function withSqlite<T>(file: string, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  const sqlite: SqliteModule = requireNodeSqlite();
  const sidecars = [`${file}-wal`, `${file}-shm`];
  const existed = sidecars.map((sidecar) => lstatOrNull(sidecar) !== null);
  const db = new sqlite.DatabaseSync(file, { readOnly });
  try {
    // The pre-flight runs before the gateway, so nothing should hold the
    // lock; a stray process that does is waited for briefly, not raced.
    db.exec("PRAGMA busy_timeout = 5000");
    return use(db);
  } finally {
    db.close();
    if (readOnly) {
      sidecars.forEach((sidecar, index) => {
        const stat = lstatOrNull(sidecar);
        if (!existed[index] && stat?.isFile() && (stat.size === 0 || sidecar.endsWith("-shm"))) {
          fs.rmSync(sidecar, { force: true });
        }
      });
    }
  }
}

function nonEmptyFile(target: string): boolean {
  const stat = lstatOrNull(target);
  return stat !== null && stat.isFile() && stat.size > 0;
}

function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function removeIfPresent(ctx: ConversionContext, target: string): void {
  if (lstatOrNull(target) && !ctx.dryRun) {
    fs.rmSync(target, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Before anything changes

function sameFile(a: string, b: string): boolean {
  const left = lstatOrNull(a);
  const right = lstatOrNull(b);
  return Boolean(left && right && left.isFile() && right.isFile() && left.ino === right.ino && left.dev === right.dev);
}

/**
 * The conditions a person has to settle, checked before the first change so
 * a refusal leaves the tree exactly as it was restored. The steps check them
 * again for themselves, because a resumed run starts part way.
 */
export function assertConvertible(ctx: ConversionContext): void {
  const configTarget = path.join(ctx.roots.stateDir, PLAYER_ONE_CONFIG_FILENAME);
  const live = resolvePlayerOneConfigPath(ctx.env);
  if (!isSamePath(live, configTarget, { realpath: false })) {
    throw new EasyConversionRefusal(
      `config: PLAYER_ONE_CONFIG_PATH names ${live}, not the state dir's ${PLAYER_ONE_CONFIG_FILENAME}; settle the config by hand`,
    );
  }
  const olds = realOldConfigFiles(ctx.roots);
  if (olds.length > 1) {
    throw new EasyConversionRefusal(
      `config: ${olds.map((file) => path.basename(file)).join(" and ")} are both real files; fold them into one by hand`,
    );
  }
  if (olds.length === 1 && lstatOrNull(configTarget) && !sameFile(olds[0], configTarget)) {
    throw new EasyConversionRefusal(
      `config: ${PLAYER_ONE_CONFIG_FILENAME} and ${path.basename(olds[0])} both exist; settle them by hand`,
    );
  }
  const dbTarget = path.join(ctx.roots.stateDir, PLAYER_ONE_DB_FILENAME);
  const legacy = path.join(ctx.roots.stateDir, LEGACY_DB_FILENAME);
  const legacyStat = lstatOrNull(legacy);
  if (legacyStat && !legacyStat.isFile()) {
    throw new EasyConversionRefusal(`databases: ${LEGACY_DB_FILENAME} is not a regular file; settle it by hand`);
  }
  if (legacyStat && legacyStat.size > 0) {
    const targetStat = lstatOrNull(dbTarget);
    if (targetStat && !(targetStat.isFile() && targetStat.size === 0 && !nonEmptyFile(`${dbTarget}-wal`))) {
      throw new EasyConversionRefusal(
        `databases: ${PLAYER_ONE_DB_FILENAME} and ${LEGACY_DB_FILENAME} both hold data; settle them by hand`,
      );
    }
    if (!targetStat && nonEmptyFile(`${dbTarget}-wal`)) {
      throw new EasyConversionRefusal(
        `databases: ${PLAYER_ONE_DB_FILENAME}-wal exists with no ${PLAYER_ONE_DB_FILENAME}; it would pair with the wrong database, settle it by hand`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Databases

/**
 * The runtime databases with a write-ahead log to fold back: every `*.db` at
 * the state root, in `jobs/` and in `resource-monitor/`. Fold's own database
 * (`fold/`, another service's volume), the codex CLI's stores and anything in
 * a workspace are not ours and are not opened.
 */
function databasesWithWal(roots: ConversionRoots): string[] {
  const dirs = [
    roots.stateDir,
    path.dirname(resolveOrchestrationDbPath({ stateDir: roots.stateDir })),
    path.join(roots.stateDir, "resource-monitor"),
  ];
  const found: string[] = [];
  for (const dir of dirs) {
    for (const entry of readDirEntries(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".db") && nonEmptyFile(file) && nonEmptyFile(`${file}-wal`)) {
        found.push(file);
      }
    }
  }
  return found;
}

/**
 * Checkpoint every runtime database's WAL into its main file before anything
 * moves, so a rename can never separate a database from its log. Required for
 * the two this conversion moves or edits (`easy.db`, the orchestration store);
 * best-effort for the rest, which stay where they are.
 */
export function checkpointDatabases(ctx: ConversionContext): void {
  const required = new Set([
    path.join(ctx.roots.stateDir, LEGACY_DB_FILENAME),
    resolveOrchestrationDbPath({ stateDir: ctx.roots.stateDir }),
  ]);
  for (const file of databasesWithWal(ctx.roots)) {
    const label = displayPath(ctx.roots, file);
    if (ctx.dryRun) {
      ctx.log.info(`databases: would checkpoint the WAL of ${label}`);
      ctx.report.databases.checkpointed.push(label);
      continue;
    }
    try {
      withSqlite(file, false, (db) => {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
        if (row?.busy) {
          throw new Error("the database is busy");
        }
      });
      if (nonEmptyFile(`${file}-wal`)) {
        throw new Error("its WAL is not empty after the checkpoint");
      }
      ctx.report.databases.checkpointed.push(label);
    } catch (error) {
      const message = `databases: could not checkpoint ${label}: ${String(error)}`;
      if (required.has(file)) {
        throw new EasyConversionRefusal(`${message}; nothing was moved`);
      }
      ctx.log.warn(`${message}; it stays where it is, so this is not fatal`);
    }
  }
  ctx.log.info(`databases: checkpointed ${ctx.report.databases.checkpointed.length} WAL(s)`);
}

function assertQuickCheck(file: string, label: string): void {
  const rows = withSqlite(
    file,
    true,
    (db) => db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: string }>,
  );
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    throw new EasyConversionRefusal(`databases: ${label} failed its quick_check after the rename`);
  }
}

/**
 * `easy.db` becomes `1p.db`, with its sidecars, through the runtime's own
 * `adoptLegacyDbFile`. Never leaves an empty `1p.db`: an empty one standing
 * in the way is removed first, a `1p.db` with data beside `easy.db` with data
 * stops the conversion, and the result must pass `quick_check`.
 */
export function adoptMainDatabase(ctx: ConversionContext): void {
  const target = path.join(ctx.roots.stateDir, PLAYER_ONE_DB_FILENAME);
  const legacy = path.join(ctx.roots.stateDir, LEGACY_DB_FILENAME);
  const legacyStat = lstatOrNull(legacy);
  if (!legacyStat) {
    ctx.log.info(`databases: no ${LEGACY_DB_FILENAME}, nothing to rename`);
    return;
  }
  if (!legacyStat.isFile()) {
    throw new EasyConversionRefusal(`databases: ${LEGACY_DB_FILENAME} is not a regular file; settle it by hand`);
  }
  if (legacyStat.size === 0) {
    ctx.log.warn(`databases: ${LEGACY_DB_FILENAME} is empty; left for the runtime, which starts a new database`);
    return;
  }
  const targetStat = lstatOrNull(target);
  if (targetStat) {
    if (!(targetStat.isFile() && targetStat.size === 0 && !nonEmptyFile(`${target}-wal`))) {
      throw new EasyConversionRefusal(
        `databases: ${PLAYER_ONE_DB_FILENAME} and ${LEGACY_DB_FILENAME} both hold data; settle them by hand`,
      );
    }
    ctx.log.info(
      `databases: ${ctx.dryRun ? "would remove" : "removing"} an empty ${PLAYER_ONE_DB_FILENAME} that stands in the way`,
    );
    for (const file of [target, `${target}-wal`, `${target}-shm`]) {
      removeIfPresent(ctx, file);
    }
  } else if (nonEmptyFile(`${target}-wal`)) {
    // A log with no database would be replayed into the renamed one (host step H1).
    throw new EasyConversionRefusal(
      `databases: ${PLAYER_ONE_DB_FILENAME}-wal exists with no ${PLAYER_ONE_DB_FILENAME}; it would pair with the wrong database, settle it by hand`,
    );
  }
  if (ctx.dryRun) {
    ctx.log.info(`databases: would rename ${LEGACY_DB_FILENAME} to ${PLAYER_ONE_DB_FILENAME}, with its sidecars`);
    ctx.report.databases.adopted = true;
    return;
  }
  if (!adoptLegacyDbFile(target)) {
    throw new EasyConversionRefusal(`databases: ${LEGACY_DB_FILENAME} was not renamed to ${PLAYER_ONE_DB_FILENAME}`);
  }
  if (!nonEmptyFile(target)) {
    throw new EasyConversionRefusal(`databases: ${PLAYER_ONE_DB_FILENAME} is empty after the rename`);
  }
  assertQuickCheck(target, PLAYER_ONE_DB_FILENAME);
  ctx.report.databases.adopted = true;
  ctx.log.info(`databases: renamed ${LEGACY_DB_FILENAME} to ${PLAYER_ONE_DB_FILENAME} (quick_check ok)`);
}

/** Zero-byte databases nothing reads, left at the state root by old resolvers. */
const STRAY_EMPTY_DATABASES = ["gateway.db", "orchestration.db"] as const;

/**
 * The stray empty databases at the state root, and the old home-tree route to
 * the orchestration store (`home/jobs/orchestration.db`, a symlink to the live
 * one). The live store is `state/jobs/orchestration.db` and stays a real file;
 * the home tree's `.bak` copies go with the junk.
 */
export function removeStrayDatabases(ctx: ConversionContext): void {
  for (const name of STRAY_EMPTY_DATABASES) {
    const file = path.join(ctx.roots.stateDir, name);
    const stat = lstatOrNull(file);
    if (!stat) {
      continue;
    }
    if (!stat.isFile() || stat.size > 0 || nonEmptyFile(`${file}-wal`)) {
      ctx.log.warn(`databases: state/${name} is not an empty file; left as it is`);
      continue;
    }
    for (const sidecar of [file, `${file}-wal`, `${file}-shm`]) {
      removeIfPresent(ctx, sidecar);
    }
    ctx.report.databases.strayRemoved.push(`state/${name}`);
  }

  const live = resolveOrchestrationDbPath({ stateDir: ctx.roots.stateDir });
  const homeCopy = path.join(ctx.roots.configHome, path.relative(ctx.roots.stateDir, live));
  const homeStat = isRealDir(path.dirname(homeCopy)) ? lstatOrNull(homeCopy) : null;
  if (homeStat) {
    if (!nonEmptyFile(live)) {
      ctx.log.warn(
        `databases: ${displayPath(ctx.roots, live)} is not a database file; ${displayPath(ctx.roots, homeCopy)} left as it is`,
      );
    } else if (homeStat.isSymbolicLink()) {
      removeIfPresent(ctx, homeCopy);
      ctx.report.databases.homeCopiesRemoved.push(displayPath(ctx.roots, homeCopy));
    } else {
      ctx.log.warn(
        `databases: ${displayPath(ctx.roots, homeCopy)} is a real file beside the live store; left as it is`,
      );
    }
  }
  const verb = ctx.dryRun ? "would remove" : "removed";
  ctx.log.info(
    `databases: ${verb} ${ctx.report.databases.strayRemoved.length} empty stray database(s) and ${ctx.report.databases.homeCopiesRemoved.length} home-tree link(s)`,
  );
}

// ---------------------------------------------------------------------------
// Fold paths

type PathColumn = { table: string; key: string; column: string; report: "memorySystems" | "workspaces" };

/**
 * The only stored content this conversion rewrites. `toFoldPath` and
 * `foldPathEquals` (canon/paths.ts, knowledge/fold-path-equals.ts) compare these
 * as text against Fold's own `root_path`, so `/home/node/.openclaw/...` reads
 * as a moved root and the heal relocates and re-indexes every project.
 */
const FOLD_PATH_COLUMNS: readonly PathColumn[] = [
  { table: "memory_systems", key: "slug", column: "system_root", report: "memorySystems" },
  { table: "memory_systems", key: "slug", column: "workspace_path", report: "memorySystems" },
  { table: "workspaces", key: "id", column: "localPath", report: "workspaces" },
];

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return new Set(rows.map((row) => String(row.name)));
}

/**
 * `memory_systems.system_root`, `memory_systems.workspace_path` and
 * `workspaces.localPath` stored under the old config home are written under
 * this build's, as the canon's `normalizeLegacyConfigHomePath` reads them.
 * Whole values only, in one transaction.
 */
export function rewriteFoldPaths(ctx: ConversionContext): void {
  const file = resolveOrchestrationDbPath({ stateDir: ctx.roots.stateDir });
  if (!isRealFile(file)) {
    ctx.log.info("fold paths: no orchestration database, nothing to rewrite");
    return;
  }
  withSqlite(file, ctx.dryRun, (db) => {
    const updates: Array<{ column: PathColumn; key: SQLInputValue; value: string }> = [];
    for (const column of FOLD_PATH_COLUMNS) {
      const columns = tableColumns(db, column.table);
      if (!columns.has(column.key) || !columns.has(column.column)) {
        continue;
      }
      const rows = db
        .prepare(`SELECT "${column.key}" AS k, "${column.column}" AS v FROM "${column.table}"`)
        .all() as Array<{ k: SQLInputValue; v: unknown }>;
      for (const row of rows) {
        if (typeof row.v !== "string") {
          continue;
        }
        const next = normalizeLegacyConfigHomePath(row.v, ctx.roots.configHome);
        if (next !== row.v) {
          updates.push({ column, key: row.k, value: next });
        }
      }
    }
    const counts = { memorySystems: new Set<SQLInputValue>(), workspaces: new Set<SQLInputValue>() };
    for (const update of updates) {
      counts[update.column.report].add(update.key);
    }
    ctx.report.foldPaths = { memorySystems: counts.memorySystems.size, workspaces: counts.workspaces.size };
    if (updates.length > 0 && !ctx.dryRun) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const update of updates) {
          const { table, key, column } = update.column;
          db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${key}" = ?`).run(update.value, update.key);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw new EasyConversionRefusal(`fold paths: the rewrite was rolled back: ${String(error)}`);
      }
    }
  });
  ctx.log.info(
    `fold paths: ${ctx.dryRun ? "would rewrite" : "rewrote"} ${ctx.report.foldPaths.memorySystems} memory system(s) and ${ctx.report.foldPaths.workspaces} workspace(s) to ${ctx.roots.configHome}`,
  );
}

// ---------------------------------------------------------------------------
// Workspaces

function readJson(file: string, parse: (text: string) => unknown = JSON.parse): unknown {
  try {
    return parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Workspace paths the config, the agent files and the orchestration store register. */
function registeredWorkspacePaths(ctx: ConversionContext): string[] {
  const values: unknown[] = [];
  const configFile = [...realOldConfigFiles(ctx.roots), path.join(ctx.roots.stateDir, PLAYER_ONE_CONFIG_FILENAME)].find(
    isRealFile,
  );
  const config = configFile ? readJson(configFile, (text) => JSON5.parse(text)) : undefined;
  if (isRecord(config) && isRecord(config.agents)) {
    if (isRecord(config.agents.defaults)) {
      values.push(config.agents.defaults.workspace);
    }
    if (Array.isArray(config.agents.list)) {
      values.push(...config.agents.list.map((entry) => (isRecord(entry) ? entry.workspace : undefined)));
    }
  }
  const agentsDir = path.join(ctx.roots.stateDir, AGENTS_DIRNAME);
  for (const entry of readDirEntries(agentsDir)) {
    if (entry.isDirectory()) {
      const file = readJson(path.join(agentsDir, entry.name, "agent.json"));
      values.push(isRecord(file) && isRecord(file.agent) ? file.agent.workspace : undefined);
    }
  }
  const orchestrationDb = resolveOrchestrationDbPath({ stateDir: ctx.roots.stateDir });
  if (isRealFile(orchestrationDb)) {
    withSqlite(orchestrationDb, true, (db) => {
      if (tableColumns(db, "workspaces").has("localPath")) {
        const rows = db.prepare(`SELECT "localPath" AS p FROM "workspaces"`).all() as Array<{ p: unknown }>;
        values.push(...rows.map((row) => row.p));
      }
    });
  }
  const home = path.dirname(ctx.roots.configHome);
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.trim() === "") {
      continue;
    }
    const mapped = normalizeLegacyConfigHomePath(value.trim(), ctx.roots.configHome);
    const expanded = mapped === "~" ? home : mapped.startsWith("~/") ? path.join(home, mapped.slice(2)) : mapped;
    if (path.isAbsolute(expanded)) {
      out.push(path.resolve(expanded));
    }
  }
  return out;
}

/**
 * Each workspace's `.openclaw/` (the setup-complete state the runtime reads
 * from `.1p/`) becomes `.1p/`, with a link left under the old name as on bare
 * metal. A workspace holding both is reported and not merged. Only workspaces
 * inside the config home or the state dir, never inside the runtime-principal
 * homes, and never through a symlinked workspace root.
 */
export function renameWorkspaceStateDirs(ctx: ConversionContext): void {
  const principals = path.join(ctx.roots.stateDir, "runtime-principals");
  const candidates = new Set<string>(conventionalWorkspaceRoots(ctx.roots, ctx.env).map((root) => path.resolve(root)));
  for (const registered of registeredWorkspacePaths(ctx)) {
    candidates.add(registered);
  }
  // Inside the roots both as written and as resolved: a symlinked directory
  // part way down must not carry the rename out of the tree.
  const realRoots = [ctx.roots.configHome, ctx.roots.stateDir].map(realpathOrSelf);
  const realPrincipals = realpathOrSelf(principals);
  const report = ctx.report.workspaces;
  for (const root of candidates) {
    const label = displayPath(ctx.roots, root);
    const real = realpathOrSelf(root);
    const inside =
      (isWithin(ctx.roots.configHome, root, { realpath: false }) ||
        isWithin(ctx.roots.stateDir, root, { realpath: false })) &&
      realRoots.some((realRoot) => isWithin(realRoot, real, { realpath: false }));
    if (
      !inside ||
      isWithin(principals, root, { realpath: false }) ||
      isWithin(realPrincipals, real, { realpath: false })
    ) {
      if (lstatOrNull(root)) {
        report.skipped.push(`${label} (outside the converted roots)`);
      }
      continue;
    }
    const rootStat = lstatOrNull(root);
    if (!rootStat) {
      continue;
    }
    if (!rootStat.isDirectory()) {
      report.skipped.push(`${label} (${rootStat.isSymbolicLink() ? "a symlink" : "not a directory"})`);
      continue;
    }
    const oldDir = path.join(root, EASY_CONFIG_HOME_DIRNAME);
    const newDir = path.join(root, WORKSPACE_STATE_DIRNAME);
    const oldStat = lstatOrNull(oldDir);
    if (isRealDir(path.join(root, ".easy"))) {
      ctx.log.warn(`workspaces: ${label}/.easy exists; not merged`);
    }
    if (!oldStat) {
      // A run stopped between the rename and the link: finish it. In an Easy
      // tree only a workspace this conversion renamed has `.1p/` and no old name.
      if (isRealDir(newDir)) {
        if (!ctx.dryRun) {
          fs.symlinkSync(WORKSPACE_STATE_DIRNAME, oldDir);
        }
        report.alreadyDone += 1;
      }
      continue;
    }
    if (oldStat.isSymbolicLink()) {
      report.alreadyDone += 1;
      continue;
    }
    if (!oldStat.isDirectory()) {
      report.skipped.push(`${label}/${EASY_CONFIG_HOME_DIRNAME} (not a directory)`);
      continue;
    }
    if (lstatOrNull(newDir)) {
      report.conflicts.push(label);
      ctx.log.warn(
        `workspaces: ${label} has both ${EASY_CONFIG_HOME_DIRNAME} and ${WORKSPACE_STATE_DIRNAME}; not merged`,
      );
      continue;
    }
    if (!ctx.dryRun) {
      fs.renameSync(oldDir, newDir);
      fs.symlinkSync(WORKSPACE_STATE_DIRNAME, oldDir);
    }
    report.renamed.push(label);
  }
  for (const skipped of report.skipped) {
    ctx.log.info(`workspaces: skipped ${skipped}`);
  }
  ctx.log.info(
    `workspaces: ${ctx.dryRun ? "would rename" : "renamed"} ${report.renamed.length} ${EASY_CONFIG_HOME_DIRNAME}/ to ${WORKSPACE_STATE_DIRNAME}/, ${report.alreadyDone} already done, ${report.conflicts.length} conflict(s)`,
  );
}

// ---------------------------------------------------------------------------
// Caches, stale links, permissions

const SKILLS_CACHE_FILENAME = "custom-skills-cache.json";

/** The custom-skills caches hold absolute paths under the old home (host step H11e); they rebuild. */
export function removeSkillCaches(ctx: ConversionContext): void {
  const files: string[] = [];
  for (const root of [ctx.roots.stateDir, ctx.roots.configHome]) {
    if (isRealDir(path.join(root, "migrations"))) {
      files.push(path.join(root, "migrations", SKILLS_CACHE_FILENAME));
    }
    const agentsDir = path.join(root, AGENTS_DIRNAME);
    if (!isRealDir(agentsDir)) {
      continue;
    }
    for (const entry of readDirEntries(agentsDir)) {
      if (entry.isDirectory()) {
        files.push(path.join(agentsDir, entry.name, SKILLS_CACHE_FILENAME));
      }
    }
  }
  for (const file of files.filter(isRealFile)) {
    removeIfPresent(ctx, file);
    ctx.report.caches.removed.push(displayPath(ctx.roots, file));
  }
  ctx.log.info(
    `caches: ${ctx.dryRun ? "would remove" : "removed"} ${ctx.report.caches.removed.length} skills cache file(s)`,
  );
}

/**
 * Old config names that are symlinks: `home/openclaw.json` points at
 * `/data/state/openclaw.json`, which the rename below takes away. A real file
 * under an old name in the home tree is reported and left.
 */
export function removeStaleConfigLinks(ctx: ConversionContext): void {
  for (const root of [ctx.roots.configHome, ctx.roots.stateDir]) {
    for (const name of LEGACY_CONFIG_FILENAMES) {
      const file = path.join(root, name);
      const stat = lstatOrNull(file);
      if (stat?.isSymbolicLink()) {
        removeIfPresent(ctx, file);
        ctx.report.homeConfigLinksRemoved.push(displayPath(ctx.roots, file));
      } else if (stat && root === ctx.roots.configHome) {
        ctx.log.warn(`config: ${displayPath(ctx.roots, file)} is a real file and not the live config; left as it is`);
      }
    }
  }
  ctx.log.info(
    `config: ${ctx.dryRun ? "would remove" : "removed"} ${ctx.report.homeConfigLinksRemoved.length} old-name config link(s)`,
  );
}

const CREDENTIAL_DIR_NAMES = new Set(["credentials", "google", "secure", "vault-keys", "service-credentials", "gws"]);
const CREDENTIAL_NAME = /secret|credential|^gws-config/iu;
const MAX_CREDENTIAL_DEPTH = 8;

function credentialRoots(roots: ConversionRoots): string[] {
  const out: string[] = [];
  for (const root of [roots.configHome, roots.stateDir]) {
    for (const entry of readDirEntries(root)) {
      if (CREDENTIAL_DIR_NAMES.has(entry.name) || CREDENTIAL_NAME.test(entry.name)) {
        out.push(path.join(root, entry.name));
      }
    }
    const agentsDir = path.join(root, AGENTS_DIRNAME);
    if (!isRealDir(agentsDir)) {
      continue;
    }
    for (const entry of readDirEntries(agentsDir)) {
      if (entry.isDirectory()) {
        out.push(path.join(agentsDir, entry.name, "auth-profiles.json"));
        if (isRealDir(path.join(agentsDir, entry.name, "agent"))) {
          out.push(path.join(agentsDir, entry.name, "agent", "auth-profiles.json"));
        }
      }
    }
  }
  return out;
}

function tightenUnder(ctx: ConversionContext, target: string, depth: number): void {
  const stat = lstatOrNull(target);
  if (!stat || stat.isSymbolicLink()) {
    return;
  }
  if (stat.isDirectory()) {
    if (depth < MAX_CREDENTIAL_DEPTH) {
      for (const entry of readDirEntries(target)) {
        tightenUnder(ctx, path.join(target, entry.name), depth + 1);
      }
    }
    return;
  }
  if (stat.isFile() && (stat.mode & 0o004) !== 0) {
    if (!ctx.dryRun) {
      fs.chmodSync(target, 0o600);
    }
    ctx.report.permissionsTightened += 1;
  }
}

/**
 * World-readable credential files (a Google `client_secret.json` at 0644, a
 * WhatsApp session file) become 0600. Only the count is logged.
 */
export function tightenCredentialModes(ctx: ConversionContext): void {
  for (const root of credentialRoots(ctx.roots)) {
    tightenUnder(ctx, root, 0);
  }
  ctx.log.info(
    `permissions: ${ctx.dryRun ? "would set" : "set"} ${ctx.report.permissionsTightened} world-readable credential file(s) to 0600`,
  );
}

// ---------------------------------------------------------------------------
// The old config home link (every boot of a converted instance)

/**
 * `~/.openclaw` -> `.1p`, so the stored paths this conversion does not rewrite
 * (flow paths, session stores, exec approvals, auth-profile links, Claude
 * Code project folders) keep resolving. `/home/node` is the container overlay,
 * so the link is gone after every restart and this runs at every boot of a
 * converted instance. Never replaces a real directory or file.
 */
export function ensureOldConfigHomeLink(roots: ConversionRoots, log: ConversionLogger, dryRun: boolean): string {
  const link = roots.oldConfigHome;
  const target = path.basename(roots.configHome);
  let status: string;
  let detail = "";
  try {
    const stat = lstatOrNull(link);
    if (stat?.isSymbolicLink()) {
      const current = fs.readlinkSync(link);
      if (current === target || isSamePath(path.resolve(path.dirname(link), current), roots.configHome)) {
        return "present";
      }
      detail = current;
      if (dryRun) {
        status = "would-repoint";
      } else {
        const tmp = `${link}.${process.pid}.tmp`;
        fs.rmSync(tmp, { force: true });
        fs.symlinkSync(target, tmp);
        fs.renameSync(tmp, link);
        status = "repointed";
      }
    } else if (stat) {
      status = "blocked";
      detail = stat.isDirectory() ? "directory" : "file";
    } else if (dryRun) {
      status = "would-create";
    } else {
      fs.symlinkSync(target, link);
      status = "created";
    }
  } catch (error) {
    log.warn(
      `old home: could not link ${link} to ${target}: ${String(error)}; stored old paths will not resolve until it exists`,
    );
    return "failed";
  }
  if (status === "blocked") {
    log.warn(
      `old home: ${link} is a real ${detail}, not a link to ${roots.configHome}; left as it is, so stored paths under it do not reach the converted tree`,
    );
  } else if (status === "repointed" || status === "would-repoint") {
    log.info(`old home: ${status === "repointed" ? "repointed" : "would repoint"} ${link} from ${detail} to ${target}`);
  } else {
    log.info(`old home: ${status === "created" ? "linked" : "would link"} ${link} to ${target}`);
  }
  return status;
}

// ---------------------------------------------------------------------------
// The config, last: its old name is the strongest sign of an unconverted tree.

/** `${OPENCLAW_*}`, `${EASY_*}` and `${CLAWDBOT_*}`: substitution throws when the variable is missing. */
const OLD_ENV_PLACEHOLDER = /(?<!\$)\$\{((?:OPENCLAW|EASY|CLAWDBOT)_[A-Z0-9_]*)\}/gu;
const INCLUDE_KEY = /["']?\$include["']?\s*:/gu;

/**
 * `openclaw.json` (or `easy.json`) becomes `1p.json`, the only name the
 * runtime reads (canon/config-path.ts). The bytes are not touched:
 * `normalizeLegacyConfig` reads the old spellings at load. This is not a live
 * config write: there is no live config until the new name exists, and the
 * file arrives under it whole, by a hard link that never replaces an existing
 * file, before the old name is removed.
 */
export function renameConfig(ctx: ConversionContext): void {
  const target = path.join(ctx.roots.stateDir, PLAYER_ONE_CONFIG_FILENAME);
  const live = resolvePlayerOneConfigPath(ctx.env);
  if (!isSamePath(live, target, { realpath: false })) {
    throw new EasyConversionRefusal(
      `config: PLAYER_ONE_CONFIG_PATH names ${live}, not the state dir's ${PLAYER_ONE_CONFIG_FILENAME}; settle the config by hand`,
    );
  }
  const olds = realOldConfigFiles(ctx.roots);
  if (olds.length === 0) {
    ctx.log.info("config: no old config file, nothing to rename");
    return;
  }
  if (olds.length > 1) {
    throw new EasyConversionRefusal(
      `config: ${olds.map((file) => path.basename(file)).join(" and ")} are both real files; fold them into one by hand`,
    );
  }
  const old = olds[0];
  const text = fs.readFileSync(old, "utf8");
  const placeholders = [...new Set([...text.matchAll(OLD_ENV_PLACEHOLDER)].map((match) => match[1]))].toSorted();
  ctx.report.config.placeholders = placeholders;
  ctx.report.config.includes = [...text.matchAll(INCLUDE_KEY)].length;
  for (const name of placeholders) {
    ctx.log.warn(
      `config: references \${${name}}; substitution throws unless ${name} is set in the environment (old env.vars keys are renamed at load, references are not)`,
    );
  }
  if (ctx.report.config.includes > 0) {
    ctx.log.warn(`config: uses $include ${ctx.report.config.includes} time(s); the included files were not scanned`);
  }
  if (lstatOrNull(target)) {
    if (sameFile(old, target)) {
      // A run stopped between the link and the unlink.
      removeIfPresent(ctx, old);
      ctx.report.config.renamedFrom = path.basename(old);
      return;
    }
    throw new EasyConversionRefusal(
      `config: ${PLAYER_ONE_CONFIG_FILENAME} and ${path.basename(old)} both exist; settle them by hand`,
    );
  }
  ctx.report.config.renamedFrom = path.basename(old);
  if (ctx.dryRun) {
    ctx.log.info(`config: would rename ${path.basename(old)} to ${PLAYER_ONE_CONFIG_FILENAME}`);
    return;
  }
  try {
    fs.linkSync(old, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || lstatOrNull(target)) {
      throw new EasyConversionRefusal(
        `config: ${PLAYER_ONE_CONFIG_FILENAME} appeared during the rename; settle it by hand`,
      );
    }
    // A filesystem without hard links: a plain rename, the target checked absent just above.
    fs.renameSync(old, target);
    ctx.log.info(`config: renamed ${path.basename(old)} to ${PLAYER_ONE_CONFIG_FILENAME}`);
    return;
  }
  fs.unlinkSync(old);
  ctx.log.info(`config: renamed ${path.basename(old)} to ${PLAYER_ONE_CONFIG_FILENAME}`);
}
