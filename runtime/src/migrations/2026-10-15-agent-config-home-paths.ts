/**
 * Write the agent paths an older build stored under its config home in this
 * build's spelling, once (operator request, 2026-10-15).
 *
 * WHY. An agent's file (`agents/<id>/agent.json`) stores two absolute paths,
 * `workspace` and `agentDir`. Before the rename they were written under the
 * old config home, as `/home/u/.openclaw/workspaces/main` or `~/.easy/...`.
 * The host step made `~/.1p` the real directory and left the old names as
 * links to it, so those paths still open the same files, and
 * `normalizeLegacyConfigHomePath` (canon/legacy-names.ts) already reads them
 * as `~/.1p/...`. The files keep the old spelling, though, until something
 * rewrites them. Writing it once means a raw read agrees with what the
 * gateway serves, and the links can go when nothing else names them.
 *
 * WHAT. In each agent file, a whole-value `workspace` or `agentDir` that the
 * read shim maps (it starts with `.easy`, `.openclaw`, `.clawdbot` or
 * `.moldbot` beside this build's config home, absolute or with a tilde) is
 * stored as the shim serves it. Nothing else in the file changes: the entry is
 * written back as it was read, in its own key order, with only those two
 * values replaced. Only in agent-files mode, where the files are the source,
 * and never a tombstoned file. An old home that is a separate real directory,
 * not a link to the config home, is reported: the shim already serves its
 * paths under `~/.1p`, and this only writes what the shim serves. Old paths in
 * the config root (`agents.defaults.workspace`, or an `agents.list` a root
 * still carries) are reported and left to the shim; every config writer
 * already persists them in the new spelling.
 *
 * HOW. Through the agent files' own locked writer, `stageAgentEntryFileChanges`,
 * under the config write lease: it checks the files against the state read
 * under the lease (CAS), replaces each file atomically at 0600, and rolls back
 * the files it wrote if anything fails. It is given only the files that need
 * the rewrite, so no other file is touched. Each candidate entry is checked
 * against the agent schema first; one that would not validate is left as it
 * is and reported, and does not hold the others back. Before committing, the
 * staged records are checked: a file created or deleted, or a key dropped,
 * rolls everything back. At most `AGENT_PATHS_PER_BOOT` files are rewritten
 * per boot, so a host with hundreds of agents converges over a few boots
 * rather than holding one for minutes.
 *
 * BACKUP. Agent files have no backup ring of their own. Before anything is
 * written, each file about to change is copied, its raw text and its entry,
 * into `<stateDir>/config-backups/agent-files-before-config-home-paths-<date>.json`
 * (0600). One file a day; every distinct earlier version of an agent is kept,
 * so a later run the same day never overwrites an older copy and adds nothing
 * when nothing differs. If the copy cannot be written, nothing is written.
 * Copies older than `AGENT_PATHS_BACKUP_RETENTION_DAYS` are removed at each
 * boot: they hold the agent entries, secrets included.
 *
 * TWO HALVES, as in `2026-09-25-xai-setup-default-api`. A migration's `run` is
 * synchronous inside the runner's transaction, and the writer holds the async
 * config lease. So the rewrite is `rewriteLegacyAgentConfigHomePaths`, a boot
 * step in `gateway/server.impl.ts` beside the xAI one, before the config is
 * loaded, and it runs only while this migration has no marker. `prepare` then
 * reads the files RAW: every ordinary reader already shows the new spelling,
 * so a check built on one would pass before anything was written. `verify` is
 * true once no file it can rewrite is left; a file it cannot (it would not
 * validate) is reported and does not hold the marker back, since the shim
 * serves it.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveConfigHome } from "../canon/config-path.js";
import { LEGACY_CONFIG_HOME_DIRNAMES, normalizeLegacyAgentEntryPaths } from "../canon/legacy-names.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import {
  type AgentEntry,
  agentFilePath,
  agentFilesEnabled,
  hasAgentDeletionTombstone,
  listAgentEntryFiles,
  readAgentFilesSourceState,
  stageAgentEntryFileChanges,
} from "../config/agent-files.js";
import type { PlayerOneConfig } from "../config/config.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../config/io.js";
import { withoutRetiredAgentEntryKeys } from "../config/retired-memory-search-keys.js";
import { isConfigWriteConflictError, withConfigWriteLease } from "../config/write-transaction.js";
import { AgentEntrySchema } from "../config/zod-schema.agent-runtime.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { playerOneMigrationMarkerKey } from "./marker-key.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const AGENT_CONFIG_HOME_PATHS_MIGRATION_ID = "2026-10-15-agent-config-home-paths";

/** The backup's directory under the state dir, beside the config's own backups. */
export const AGENT_PATHS_BACKUP_DIRNAME = "config-backups";
export const AGENT_PATHS_BACKUP_PREFIX = "agent-files-before-config-home-paths-";
/** How long a backup is kept. */
export const AGENT_PATHS_BACKUP_RETENTION_DAYS = 30;
/**
 * The most agent files one boot rewrites. The writer re-reads the agents tree
 * for every file it writes, so one pass over hundreds would hold boot for
 * minutes; a larger host converges over a few boots instead, the runner
 * marking the migration only once none is left.
 */
export const AGENT_PATHS_PER_BOOT = 50;

type Logger = { info: (message: string) => void; warn: (message: string) => void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The old config homes beside this build's that exist as a separate directory, not a link to it. */
export function separateOldHomes(configHome: string = resolveConfigHome()): string[] {
  let configReal = configHome;
  try {
    configReal = fs.realpathSync(configHome);
  } catch {
    // No config home on disk: an existing old home cannot resolve to it.
  }
  const separate: string[] = [];
  for (const dirname of LEGACY_CONFIG_HOME_DIRNAMES) {
    const old = path.join(path.dirname(configHome), dirname);
    try {
      if (fs.realpathSync(old) !== configReal) {
        separate.push(old);
      }
    } catch {
      // Absent: nothing to warn about.
    }
  }
  return separate;
}

/** Whether a config root still stores an agent path the read shim maps. */
export function rootStoresOldAgentPaths(root: unknown, configHome: string = resolveConfigHome()): boolean {
  if (!isRecord(root) || !isRecord(root.agents)) {
    return false;
  }
  const entries = [root.agents.defaults, ...(Array.isArray(root.agents.list) ? root.agents.list : [])];
  return entries.some((entry) => isRecord(entry) && normalizeLegacyAgentEntryPaths(entry, configHome) !== entry);
}

type RawAgentFile = { id: string; filePath: string; raw: string; agent: Record<string, unknown> };
type PendingAgentFile = RawAgentFile & { next: Record<string, unknown> };
type RefusedAgentFile = { id: string; filePath: string; reason: string };

/**
 * The agent files the config reads, as stored: the ids `listAgentEntryFiles`
 * accepts, without a deletion tombstone (the writer skips those, so one would
 * stay pending for ever), each read raw, neither schema-parsed nor
 * normalised. Empty outside agent-files mode, where the files are not the
 * source.
 */
function readRawAgentFiles(env: NodeJS.ProcessEnv): RawAgentFile[] {
  if (!agentFilesEnabled(env)) {
    return [];
  }
  const out: RawAgentFile[] = [];
  for (const entry of listAgentEntryFiles(env).entries) {
    if (hasAgentDeletionTombstone(entry.id, env)) {
      continue;
    }
    const filePath = agentFilePath(entry.id, env);
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const agent = (JSON.parse(raw) as { agent?: unknown })?.agent;
      if (isRecord(agent)) {
        out.push({ id: entry.id, filePath, raw, agent });
      }
    } catch {
      // Unreadable now: listAgentEntryFiles reports it, and it has nothing to rewrite.
    }
  }
  return out;
}

/** The agent files to rewrite, and those whose rewritten entry would not validate. */
function scanAgentFiles(
  env: NodeJS.ProcessEnv,
  configHome: string,
): { pending: PendingAgentFile[]; refused: RefusedAgentFile[] } {
  const pending: PendingAgentFile[] = [];
  const refused: RefusedAgentFile[] = [];
  for (const file of readRawAgentFiles(env)) {
    const paths = normalizeLegacyAgentEntryPaths(file.agent, configHome);
    if (paths === file.agent) {
      continue;
    }
    // A file rewritten for its paths loses memory search's retired key
    // settings in the same write: the strict schema refuses them, and the
    // reader drops them anyway (config/retired-memory-search-keys.ts).
    const next = withoutRetiredAgentEntryKeys(paths);
    const checked = AgentEntrySchema.safeParse(next);
    if (checked.success) {
      pending.push({ ...file, next });
    } else {
      const issue = checked.error.issues[0];
      refused.push({
        id: file.id,
        filePath: file.filePath,
        reason: issue ? `${issue.path.join(".") || "<entry>"}: ${issue.message}` : "it does not validate",
      });
    }
  }
  return { pending, refused };
}

/** The agent files still stored under an old config home that this migration can rewrite. */
export function findLegacyAgentPathFiles(params: { env?: NodeJS.ProcessEnv; configHome?: string } = {}): string[] {
  return scanAgentFiles(params.env ?? process.env, params.configHome ?? resolveConfigHome()).pending.map(
    (file) => file.id,
  );
}

type BackupVersion = { savedAt: string; file: string; raw: string; agent: Record<string, unknown> };
type BackupDocument = { migration: string; createdAt: string; agents: Record<string, BackupVersion[]> };

function backupDir(env: NodeJS.ProcessEnv): string {
  return path.join(resolvePlayerOneStateDir(env), AGENT_PATHS_BACKUP_DIRNAME);
}

/**
 * Copy the files about to change beside the config's own backups: one file a
 * day, keeping every distinct earlier version of each agent, so a later run
 * never overwrites an older copy and a run with nothing new writes nothing.
 * Written whole to a 0600 temporary file and renamed into place; throws when
 * it cannot be written, which stops the rewrite.
 */
function writeAgentFilesBackup(files: PendingAgentFile[], env: NodeJS.ProcessEnv, now: Date): string {
  const dir = backupDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${AGENT_PATHS_BACKUP_PREFIX}${now.toISOString().slice(0, 10)}.json`);
  let createdAt = now.toISOString();
  // A Map, not an object: an agent id such as `constructor` must not meet Object.prototype.
  const agents = new Map<string, BackupVersion[]>();
  const exists = fs.existsSync(target);
  if (exists) {
    const existing = JSON.parse(fs.readFileSync(target, "utf-8")) as Partial<BackupDocument>;
    if (existing.migration !== AGENT_CONFIG_HOME_PATHS_MIGRATION_ID || !isRecord(existing.agents)) {
      throw new Error(`${target} is not a backup this migration wrote; leaving it and the agent files as they are`);
    }
    createdAt = typeof existing.createdAt === "string" ? existing.createdAt : createdAt;
    for (const [id, versions] of Object.entries(existing.agents)) {
      agents.set(id, Array.isArray(versions) ? versions : []);
    }
  }
  let added = 0;
  for (const file of files) {
    const versions = agents.get(file.id) ?? [];
    agents.set(file.id, versions);
    if (!versions.some((version) => version.raw === file.raw)) {
      versions.push({ savedAt: now.toISOString(), file: file.filePath, raw: file.raw, agent: file.agent });
      added += 1;
    }
  }
  if (exists && added === 0) {
    return target;
  }
  const document: BackupDocument = {
    migration: AGENT_CONFIG_HOME_PATHS_MIGRATION_ID,
    createdAt,
    agents: Object.fromEntries(agents),
  };
  const tmp = `${target}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  let renamed = false;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      fs.rmSync(tmp, { force: true });
    }
  }
  return target;
}

/** Remove this migration's backups older than the retention window. Best-effort. */
function pruneAgentFilesBackups(env: NodeJS.ProcessEnv, now: Date, logger: Logger): void {
  const dir = backupDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = now.getTime() - AGENT_PATHS_BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const name of names) {
    const match = /^(\d{4}-\d{2}-\d{2})\.json$/u.exec(
      name.startsWith(AGENT_PATHS_BACKUP_PREFIX) ? name.slice(AGENT_PATHS_BACKUP_PREFIX.length) : "",
    );
    const day = match ? Date.parse(`${match[1]}T00:00:00.000Z`) : Number.NaN;
    if (Number.isNaN(day) || day >= cutoff) {
      continue;
    }
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      logger.info(`gateway: removed ${name}: agent-path backups are kept ${AGENT_PATHS_BACKUP_RETENTION_DAYS} days`);
    } catch (error) {
      logger.warn(`gateway: could not remove ${name}: ${String(error)}`);
    }
  }
}

function hasMarker(): boolean {
  const row = getPlayerOneDb()
    .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(AGENT_CONFIG_HOME_PATHS_MIGRATION_ID));
  return row !== undefined;
}

export type AgentConfigHomePathsOutcome = "absent" | "migrated-before" | "rewritten" | "unchanged" | "failed";

/**
 * The rewrite, at boot before the config is loaded, while this migration has
 * no marker. Old backups are pruned at every boot. Fail-open: any failure is
 * logged, every file written is rolled back, and the next boot tries again.
 */
export async function rewriteLegacyAgentConfigHomePaths(params: {
  configPath: string;
  bootRoot: unknown;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): Promise<AgentConfigHomePathsOutcome> {
  if (!isGatewayProcess()) {
    return "absent";
  }
  const env = params.env ?? process.env;
  const now = (params.now ?? (() => new Date()))();
  const configHome = resolveConfigHome();
  try {
    pruneAgentFilesBackups(env, now, params.logger);
    if (hasMarker()) {
      return "migrated-before";
    }
    for (const separate of separateOldHomes(configHome)) {
      params.logger.warn(
        `gateway: ${separate} is a separate directory, not a link to ${configHome}: paths stored under it are already served under ${configHome}`,
      );
    }
    if (rootStoresOldAgentPaths(params.bootRoot, configHome)) {
      params.logger.info(
        `gateway: the config's agents block still names an old config home; it is served under ${configHome}, and the next config save stores it so`,
      );
    }
    const scan = scanAgentFiles(env, configHome);
    for (const refused of scan.refused) {
      params.logger.warn(
        `gateway: left agent ${refused.id} (${refused.filePath}) as it is: with its paths rewritten it would not validate (${refused.reason}); it is still served under ${configHome}`,
      );
    }
    if (scan.pending.length === 0) {
      return "absent";
    }
    const written = await withConfigWriteLease(
      { configPath: params.configPath, label: "agent-config-home-paths" },
      async (lease) => {
        const expectedSource = readAgentFilesSourceState(env);
        const files = scanAgentFiles(env, configHome)
          .pending.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, AGENT_PATHS_PER_BOOT);
        if (files.length === 0) {
          return { ids: [] as string[], backup: "" };
        }
        const backup = writeAgentFilesBackup(files, env, now);
        const stage = stageAgentEntryFileChanges({
          configPath: params.configPath,
          lease,
          candidateConfig: { agents: { list: files.map((file) => file.next as AgentEntry) } } as PlayerOneConfig,
          authoritativeAgentIds: files.map((file) => file.id),
          expectedSource,
          env,
        });
        try {
          const wrong = stage.records.find(
            (record) => record.action !== "write" || record.removedKeys.length > 0 || record.preservedKeys.length > 0,
          );
          if (wrong) {
            throw new Error(
              `the writer would ${wrong.action} agents/${wrong.id}` +
                (wrong.removedKeys.length > 0 ? ` and drop ${wrong.removedKeys.join(", ")}` : "") +
                "; only path rewrites are allowed",
            );
          }
          stage.commit();
        } catch (error) {
          stage.rollback();
          throw error;
        }
        return { ids: stage.records.map((record) => record.id), backup };
      },
    );
    clearConfigCache();
    clearConfigSnapshotCache();
    if (written.ids.length === 0) {
      return "unchanged";
    }
    params.logger.info(
      `gateway: agent paths now stored under ${configHome}: ${written.ids.length} agent file(s); the files as they were are in ${written.backup}`,
    );
    return "rewritten";
  } catch (error) {
    const why = isConfigWriteConflictError(error) ? "an agent file changed under it" : String(error);
    params.logger.warn(
      `gateway: could not rewrite the agent paths stored under an old config home, so no agent file was changed; the next boot tries again: ${why}`,
    );
    return "failed";
  }
}

function readPrepared(context: PlayerOneMigrationContext): { agentIds: string[] } | undefined {
  const prepared = context.prepared as { agentIds?: unknown } | undefined;
  return Array.isArray(prepared?.agentIds) ? { agentIds: prepared.agentIds as string[] } : undefined;
}

export function createAgentConfigHomePathsMigration(): PlayerOneMigration {
  return {
    id: AGENT_CONFIG_HOME_PATHS_MIGRATION_ID,
    introducedIn: "4.0.1",
    kind: "boot-once",
    prepare: async () => ({ agentIds: findLegacyAgentPathFiles() }),
    deferral: (context) => (readPrepared(context) ? undefined : "its agent-file read did not answer on this boot"),
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("the stored agent paths were not read on this boot; the next boot tries again");
      }
      if (prepared.agentIds.length > 0) {
        throw new Error(
          `${prepared.agentIds.length} agent file(s) still store a path under an old config home; the boot step rewrites them on the next boot`,
        );
      }
    },
    // No file this migration can rewrite is left. One it cannot (see the
    // header) does not count: the read shim serves it, and it is reported.
    verify: (context) => {
      const prepared = readPrepared(context);
      return prepared !== undefined && prepared.agentIds.length === 0;
    },
  };
}

export const migration: PlayerOneMigration = createAgentConfigHomePathsMigration();
