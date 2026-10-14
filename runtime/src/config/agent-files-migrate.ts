// One-time (idempotent) boot migration for per-agent registration files.
//
// The migration is a raw structural config transaction: it preserves literal
// ${VAR} and $include syntax, stages agent files reversibly, and changes the
// root only after the exact root/include/agent source graph is rechecked under
// the shared config lease. A stale boot snapshot is never write authority.

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  AGENTS_BACKUP_BASENAME,
  AGENTS_BACKUP_FORMAT,
  AGENTS_BACKUP_PENDING_BASENAME,
  createAgentsListStandingBackupArtifact,
} from "./agent-files-backup.js";
import { type AgentEntry, type AgentEntryFileReadResult, agentFilesMode, listAgentEntryFiles } from "./agent-files.js";
import { configLogger, writeRawConfigStructuralTransaction } from "./io.js";
import type { PlayerOneConfig, ConfigFileSnapshot } from "./types.js";
import { hashConfigSourceRaw, isConfigWriteConflictError, type ConfigSourceIdentity } from "./write-transaction.js";

export { AGENTS_BACKUP_BASENAME, AGENTS_BACKUP_PENDING_BASENAME };

export type AgentFilesMigrationResult = {
  total: number;
  written: number;
  prunedFromConfig: number;
  rematerialized: number;
  divergence: string[];
};

type MigrationLogger = Pick<typeof console, "info" | "warn">;

type MigrationPlanState = {
  sourceEntries: AgentEntry[];
  beforeFiles: AgentEntryFileReadResult;
  prunedFromConfig: number;
  rematerialized: number;
};

function configuredEntries(config: PlayerOneConfig): AgentEntry[] {
  return Array.isArray(config.agents?.list)
    ? config.agents.list.filter((entry): entry is AgentEntry => Boolean(entry?.id))
    : [];
}

function cloneRawRoot(snapshot: ConfigFileSnapshot): Record<string, unknown> {
  if (typeof snapshot.parsed !== "object" || snapshot.parsed === null || Array.isArray(snapshot.parsed)) {
    throw new Error("agent-files migration requires an object config root");
  }
  return structuredClone(snapshot.parsed) as Record<string, unknown>;
}

function rawAgentsRecord(rawRoot: Record<string, unknown>): Record<string, unknown> | null {
  const agents = rawRoot.agents;
  return typeof agents === "object" && agents !== null && !Array.isArray(agents)
    ? (agents as Record<string, unknown>)
    : null;
}

function configWithAgentList(config: PlayerOneConfig, entries: AgentEntry[]): PlayerOneConfig {
  return {
    ...config,
    agents: {
      ...config.agents,
      list: entries,
    },
  };
}

function fileEntriesById(files: AgentEntryFileReadResult): Map<string, AgentEntry> {
  return new Map(files.entries.map((entry) => [normalizeAgentId(entry.id), entry]));
}

function computeDivergence(params: {
  sourceEntries: readonly AgentEntry[];
  files: AgentEntryFileReadResult;
  mode: "dual" | "only";
}): string[] {
  const divergence = params.files.issues.map((issue) => `invalid-file: ${issue}`);
  const byId = fileEntriesById(params.files);
  const sourceIds = new Set<string>();
  for (const entry of params.sourceEntries) {
    const id = normalizeAgentId(entry.id);
    if (!id || id !== entry.id) {
      divergence.push(`invalid-file: agent id "${entry.id}" is not canonical`);
    }
    if (id) {
      sourceIds.add(id);
    }
    if (!id || !byId.has(id)) {
      divergence.push(`missing-file: ${entry.id}`);
    }
  }
  if (params.mode === "dual") {
    for (const entry of params.files.entries) {
      if (!sourceIds.has(normalizeAgentId(entry.id))) {
        divergence.push(`file-only: ${entry.id}`);
      }
    }
  }
  return divergence;
}

function countWrittenSourceEntries(params: {
  sourceEntries: readonly AgentEntry[];
  beforeFiles: AgentEntryFileReadResult;
  afterFiles: AgentEntryFileReadResult;
}): number {
  const beforeById = fileEntriesById(params.beforeFiles);
  const afterById = fileEntriesById(params.afterFiles);
  let written = 0;
  for (const entry of params.sourceEntries) {
    const id = normalizeAgentId(entry.id);
    if (
      id === entry.id &&
      isDeepStrictEqual(afterById.get(id), entry) &&
      !isDeepStrictEqual(beforeById.get(id), entry)
    ) {
      written += 1;
    }
  }
  return written;
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return (
    process.platform === "win32" &&
    (code === "EACCES" ||
      code === "EBADF" ||
      code === "EINVAL" ||
      code === "EISDIR" ||
      code === "ENOTSUP" ||
      code === "EPERM")
  );
}

function syncFilePath(filePath: string): void {
  const fd = fs.openSync(filePath, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(directoryPath: string): void {
  let fd: number;
  try {
    fd = fs.openSync(directoryPath, "r");
  } catch (error) {
    if (isUnsupportedDirectorySyncError(error)) {
      return;
    }
    throw error;
  }
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (!isUnsupportedDirectorySyncError(error)) {
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function unlinkAndSyncDirectory(filePath: string): void {
  fs.unlinkSync(filePath);
  syncDirectory(path.dirname(filePath));
}

function assertBackupArtifactPathSafe(
  artifactPath: string,
  configPath: string,
  protectedSources: readonly ConfigSourceIdentity[],
): void {
  const canonicalConfigPath = fs.realpathSync(configPath);
  const resolvedArtifactPath = path.resolve(artifactPath);
  if (
    path.dirname(resolvedArtifactPath) !== path.dirname(canonicalConfigPath) ||
    resolvedArtifactPath === canonicalConfigPath
  ) {
    throw new Error("agent-files migration backups must be config-directory siblings");
  }
  const protectedPaths = new Set<string>([canonicalConfigPath]);
  for (const source of protectedSources) {
    protectedPaths.add(path.resolve(source.canonicalPath));
    for (const include of source.includes) {
      protectedPaths.add(path.resolve(include.canonicalPath));
    }
  }
  if (protectedPaths.has(resolvedArtifactPath)) {
    throw new Error("agent-files migration backup path collides with a config source");
  }

  let artifactLstat: fs.Stats;
  try {
    artifactLstat = fs.lstatSync(resolvedArtifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (artifactLstat.isSymbolicLink()) {
    throw new Error("agent-files migration backup path must not be a symbolic link");
  }
  const [artifactRealPath, artifactStat] = [fs.realpathSync(resolvedArtifactPath), fs.statSync(resolvedArtifactPath)];
  for (const protectedPath of protectedPaths) {
    let protectedStat: fs.Stats;
    let protectedRealPath: string;
    try {
      protectedStat = fs.statSync(protectedPath);
      protectedRealPath = fs.realpathSync(protectedPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (
      path.resolve(artifactRealPath) === path.resolve(protectedRealPath) ||
      (artifactStat.dev === protectedStat.dev && artifactStat.ino === protectedStat.ino)
    ) {
      throw new Error("agent-files migration backup path aliases a config source");
    }
  }
}

function publishPendingBackup(
  pendingPath: string,
  targetPath: string,
  configPath: string,
  protectedSources: readonly ConfigSourceIdentity[],
): void {
  assertBackupArtifactPathSafe(pendingPath, configPath, protectedSources);
  assertBackupArtifactPathSafe(targetPath, configPath, protectedSources);
  syncFilePath(pendingPath);
  // Never copy over the target: copy follows symlink and hardlink aliases. An
  // atomic rename either publishes the durable pending inode or leaves it for
  // the next boot to recover safely.
  fs.renameSync(pendingPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX modes.
  }
  syncDirectory(path.dirname(targetPath));
}

function recoverPendingAgentsBackup(params: {
  configPath: string;
  snapshot: ConfigFileSnapshot;
  sourceIdentity: ConfigSourceIdentity;
  logger: MigrationLogger;
}): void {
  const canonicalConfigPath = fs.realpathSync(params.configPath);
  const dir = path.dirname(canonicalConfigPath);
  const pendingPath = path.join(dir, AGENTS_BACKUP_PENDING_BASENAME);
  if (!fs.existsSync(pendingPath)) {
    return;
  }
  assertBackupArtifactPathSafe(pendingPath, canonicalConfigPath, [params.sourceIdentity]);
  let pending: {
    format?: unknown;
    sourceRootHash?: unknown;
    committedRootHash?: unknown;
    agents?: unknown;
  };
  try {
    pending = JSON.parse(fs.readFileSync(pendingPath, "utf-8")) as typeof pending;
  } catch (error) {
    unlinkAndSyncDirectory(pendingPath);
    params.logger.warn(`agent-files-migration: removed invalid staged standing backup: ${String(error)}`);
    return;
  }
  const valid =
    pending.format === AGENTS_BACKUP_FORMAT &&
    typeof pending.sourceRootHash === "string" &&
    typeof pending.committedRootHash === "string" &&
    Array.isArray(pending.agents);
  if (!valid || typeof params.snapshot.raw !== "string") {
    unlinkAndSyncDirectory(pendingPath);
    params.logger.warn("agent-files-migration: removed unusable staged standing backup");
    return;
  }

  const currentHash = hashConfigSourceRaw(params.snapshot.raw);
  const rawList = rawAgentsRecord(cloneRawRoot(params.snapshot))?.list;
  const rootStillCarriesRoster = Array.isArray(rawList) && rawList.length > 0;
  if (currentHash === pending.sourceRootHash || rootStillCarriesRoster) {
    // The root prune did not commit (or the roster was deliberately restored).
    unlinkAndSyncDirectory(pendingPath);
    return;
  }
  if (currentHash === pending.committedRootHash || !rootStillCarriesRoster) {
    publishPendingBackup(pendingPath, path.join(dir, AGENTS_BACKUP_BASENAME), canonicalConfigPath, [
      params.sourceIdentity,
    ]);
    params.logger.info("agent-files-migration: finalized the standing agents backup from an interrupted prior commit");
  }
}

export async function migrateAgentsListToFiles(params: {
  /** Retained for source compatibility; the transaction always rereads under its lease. */
  config: PlayerOneConfig;
  configPath: string;
  env?: NodeJS.ProcessEnv;
  logger?: MigrationLogger;
}): Promise<AgentFilesMigrationResult | null> {
  const env = params.env ?? process.env;
  const logger = params.logger ?? configLogger;
  const mode = agentFilesMode(env);
  if (mode === "off") {
    return null;
  }

  // Read the pre-state ONCE, before the transaction, and use it as the fallback
  // when the transaction fails before its mutate step ever runs. The fallback
  // used to be an EMPTY file list, and every file that already existed then
  // counted as "written this boot": three tenants upgrading from the 0.3.171 /
  // 0.3.176 fleet floor logged "N written, N config entries, divergence: none"
  // on a boot where nothing was written, nothing was pruned, and the root still
  // carried agents.list. A false success is worse than the failure it hides.
  const beforeFilesAtEntry = listAgentEntryFiles(env);
  const planState: { current: MigrationPlanState | null } = { current: null };
  let persisted = false;
  let transactionSucceeded = false;
  let failureReason: string | null = null;
  let committedCounts = { prunedFromConfig: 0, rematerialized: 0 };
  try {
    committedCounts = await writeRawConfigStructuralTransaction({
      configPath: params.configPath,
      env,
      label: "agent-files-boot-migration",
      mutate: (snapshot, context) => {
        recoverPendingAgentsBackup({
          configPath: params.configPath,
          snapshot,
          sourceIdentity: context.sourceIdentity,
          logger,
        });
        const rawRoot = cloneRawRoot(snapshot);
        const sourceEntries = configuredEntries(snapshot.config);
        const beforeFiles = listAgentEntryFiles(env);
        const sourceIds = new Set(sourceEntries.map((entry) => normalizeAgentId(entry.id)));
        const fileOnly = beforeFiles.entries.filter((entry) => !sourceIds.has(normalizeAgentId(entry.id)));

        let nextRaw = snapshot.raw ?? "";
        let prunedFromConfig = 0;
        let rematerialized = 0;
        let postCommitArtifact:
          | {
              targetPath: string;
              stagedPath: string;
              content: string;
            }
          | undefined;
        const rawAgents = rawAgentsRecord(rawRoot);

        if (mode === "only") {
          const rawList = rawAgents?.list;
          if (rawAgents && Array.isArray(rawList) && rawList.length > 0) {
            delete rawAgents.list;
            nextRaw = `${JSON.stringify(rawRoot, null, 2)}\n`;
            prunedFromConfig = rawList.length;
            postCommitArtifact = createAgentsListStandingBackupArtifact({
              configPath: fs.realpathSync(params.configPath),
              sourceRaw: snapshot.raw,
              sourceParsed: snapshot.parsed,
              committedRaw: nextRaw,
              committedParsed: rawRoot,
            });
            if (!postCommitArtifact) {
              throw new Error("agent-files migration could not build its standing backup");
            }
          }
        } else if (fileOnly.length > 0) {
          const writableAgents = rawAgents ?? {};
          if (!rawAgents) {
            rawRoot.agents = writableAgents;
          }
          const rawList = Array.isArray(writableAgents.list) ? writableAgents.list : [];
          writableAgents.list = rawList;
          const rawIds = new Set(
            rawList
              .map((entry) => {
                if (!entry || typeof entry !== "object" || !("id" in entry)) {
                  return "";
                }
                const id = (entry as { id?: unknown }).id;
                return typeof id === "string" ? normalizeAgentId(id) : "";
              })
              .filter(Boolean),
          );
          const toAdd = fileOnly.filter((entry) => !rawIds.has(normalizeAgentId(entry.id)));
          if (toAdd.length > 0) {
            rawList.push(...toAdd);
            nextRaw = `${JSON.stringify(rawRoot, null, 2)}\n`;
            rematerialized = toAdd.length;
          }
        }

        const stagedEntries = mode === "dual" ? [...sourceEntries, ...fileOnly] : sourceEntries;
        planState.current = {
          sourceEntries,
          beforeFiles,
          prunedFromConfig,
          rematerialized,
        };
        return {
          raw: nextRaw,
          agentConfig: configWithAgentList(snapshot.config, stagedEntries),
          requiredAgentFileEntries: mode === "only" && prunedFromConfig > 0 ? sourceEntries : undefined,
          postCommitArtifact,
          result: { prunedFromConfig, rematerialized },
        };
      },
    });
    transactionSucceeded = true;
  } catch (error) {
    persisted = Boolean(error && typeof error === "object" && "persisted" in error && error.persisted === true);
    const failedPlan = planState.current;
    if (persisted && failedPlan) {
      committedCounts = {
        prunedFromConfig: failedPlan.prunedFromConfig,
        rematerialized: failedPlan.rematerialized,
      };
      logger.warn(
        `agent-files-migration: config transaction persisted but finalization failed; it will recover on the next boot: ${String(error)}`,
      );
    } else if (isConfigWriteConflictError(error)) {
      // A genuine race: another writer moved the config under the transaction.
      // This one really does clear itself, so "retry next boot" is honest here.
      failureReason = "config changed under the transaction";
      logger.warn(`agent-files-migration: config changed under the migration; retry next boot: ${String(error)}`);
    } else {
      // Everything else is a refusal, not a race. Saying "retry next boot" of a
      // condition nothing in the boot sequence clears is how this hid for months
      // on the fleet: name what is missing and say the retry will not fix it.
      failureReason = String(error);
      logger.warn(
        `agent-files-migration: REFUSED, and a retry cannot clear it on its own: ${String(error)} ` +
          "-- agents.list stays in 1p.json and no standing agents backup is written until this is resolved.",
      );
    }
  }

  const finalPlan = planState.current;
  const sourceEntries = finalPlan?.sourceEntries ?? configuredEntries(params.config);
  const beforeFiles = finalPlan?.beforeFiles ?? beforeFilesAtEntry;
  const afterFiles = listAgentEntryFiles(env);
  const divergence = computeDivergence({ sourceEntries, files: afterFiles, mode });
  const written = countWrittenSourceEntries({ sourceEntries, beforeFiles, afterFiles });
  const prunedFromConfig = transactionSucceeded || persisted ? committedCounts.prunedFromConfig : 0;
  const rematerialized = transactionSucceeded || persisted ? committedCounts.rematerialized : 0;

  logger.info(
    `agent-files-migration: mode=${mode}` +
      // Say up front that the transaction did not run, so the counts after it
      // are read as a report on disk state and not as work this boot did.
      (failureReason === null ? "" : ` (TRANSACTION DID NOT COMMIT: ${failureReason})`) +
      `, ${written} written, ${sourceEntries.length} config entries` +
      (prunedFromConfig > 0
        ? `, pruned ${prunedFromConfig} from 1p.json (standing backup: ${AGENTS_BACKUP_BASENAME})`
        : "") +
      (rematerialized > 0 ? `, rematerialized ${rematerialized} into 1p.json` : "") +
      `, divergence: ${divergence.length > 0 ? divergence.join("; ") : "none"}`,
  );
  return {
    total: sourceEntries.length,
    written,
    prunedFromConfig,
    rematerialized,
    divergence,
  };
}
