import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listAgentIds, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  resolveAgentSessionDirsFromAgentsDir,
  resolveAgentSessionDirsFromAgentsDirSync,
} from "../../agents/session-dirs.js";
import { resolveRequiredHomeDir } from "../../infra/home-dir.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../../routing/session-key.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveStateDir } from "../paths.js";
import type { PlayerOneConfig } from "../types.player-one.js";
import { resolveAgentsDirFromSessionStorePath, resolveStorePath } from "./paths.js";
import { onSessionNamespaceWrite, sessionStoreNamespace } from "./sessions-db.js";

export type SessionStoreSelectionOptions = {
  store?: string;
  agent?: string;
  allAgents?: boolean;
};

export type SessionStoreTarget = {
  agentId: string;
  storePath: string;
};

export type SessionStoreDiscoveryIssue = {
  code:
    | "agents_root_unreadable"
    | "store_path_unreadable"
    | "target_invalid"
    | "unmapped_db_namespace"
    | "namespace_target_collision";
  errno?: string;
  agentId?: string;
};

export type SessionStoreTargetDiscoveryResult = {
  targets: SessionStoreTarget[];
  issues: SessionStoreDiscoveryIssue[];
};

const NON_FATAL_DISCOVERY_ERROR_CODES = new Set(["EACCES", "ELOOP", "ENOENT", "ENOTDIR", "EPERM", "ESTALE"]);

function dedupeTargetsByStorePath(targets: SessionStoreTarget[]): SessionStoreTarget[] {
  const deduped = new Map<string, SessionStoreTarget>();
  for (const target of targets) {
    if (!deduped.has(target.storePath)) {
      deduped.set(target.storePath, target);
    }
  }
  return [...deduped.values()];
}

function shouldSkipDiscoveryError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && NON_FATAL_DISCOVERY_ERROR_CODES.has(code);
}

function isWithinRoot(realPath: string, realRoot: string): boolean {
  return realPath === realRoot || realPath.startsWith(`${realRoot}${path.sep}`);
}

function shouldSkipDiscoveredAgentDirName(dirName: string, agentId: string): boolean {
  // Avoid collapsing arbitrary directory names like "###" into the default main agent.
  // Human-friendly names like "Retired Agent" are still allowed because they normalize to
  // a non-default stable id and preserve the intended retired-store discovery behavior.
  return agentId === DEFAULT_AGENT_ID && dirName.trim().toLowerCase() !== DEFAULT_AGENT_ID;
}

function resolveValidatedDiscoveredStorePathSync(params: {
  sessionsDir: string;
  agentsRoot: string;
  realAgentsRoot?: string;
}): string | undefined {
  const storePath = path.join(params.sessionsDir, "sessions.json");
  try {
    const stat = fsSync.lstatSync(storePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return undefined;
    }
    const realStorePath = fsSync.realpathSync.native(storePath);
    const realAgentsRoot = params.realAgentsRoot ?? fsSync.realpathSync.native(params.agentsRoot);
    return isWithinRoot(realStorePath, realAgentsRoot) ? realStorePath : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      // Post-migration the sessions.json FILE no longer exists -- the store
      // lives in the shared SQLite DB, keyed by the agent namespace derived
      // from this path. Validate the sessions DIRECTORY is a real path within
      // the agents root and return the logical store path so the SQLite-backed
      // store is still discovered (symlinked dirs that escape root are rejected).
      return resolveLogicalStorePathWithinRootSync(params);
    }
    if (shouldSkipDiscoveryError(err)) {
      return undefined;
    }
    throw err;
  }
}

function resolveLogicalStorePathWithinRootSync(params: {
  sessionsDir: string;
  agentsRoot: string;
  realAgentsRoot?: string;
}): string | undefined {
  try {
    const realSessionsDir = fsSync.realpathSync.native(params.sessionsDir);
    const realAgentsRoot = params.realAgentsRoot ?? fsSync.realpathSync.native(params.agentsRoot);
    return isWithinRoot(realSessionsDir, realAgentsRoot) ? path.join(realSessionsDir, "sessions.json") : undefined;
  } catch (err) {
    if (shouldSkipDiscoveryError(err)) {
      return undefined;
    }
    throw err;
  }
}

async function resolveValidatedDiscoveredStorePath(params: {
  sessionsDir: string;
  agentsRoot: string;
  realAgentsRoot?: string;
}): Promise<string | undefined> {
  const storePath = path.join(params.sessionsDir, "sessions.json");
  try {
    const stat = await fs.lstat(storePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return undefined;
    }
    const realStorePath = await fs.realpath(storePath);
    const realAgentsRoot = params.realAgentsRoot ?? (await fs.realpath(params.agentsRoot));
    return isWithinRoot(realStorePath, realAgentsRoot) ? realStorePath : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      // Post-migration the sessions.json file is gone (store lives in SQLite).
      // Validate the sessions dir is within-root and return the logical path.
      return resolveLogicalStorePathWithinRoot(params);
    }
    if (shouldSkipDiscoveryError(err)) {
      return undefined;
    }
    throw err;
  }
}

async function resolveLogicalStorePathWithinRoot(params: {
  sessionsDir: string;
  agentsRoot: string;
  realAgentsRoot?: string;
}): Promise<string | undefined> {
  try {
    const realSessionsDir = await fs.realpath(params.sessionsDir);
    const realAgentsRoot = params.realAgentsRoot ?? (await fs.realpath(params.agentsRoot));
    return isWithinRoot(realSessionsDir, realAgentsRoot) ? path.join(realSessionsDir, "sessions.json") : undefined;
  } catch (err) {
    if (shouldSkipDiscoveryError(err)) {
      return undefined;
    }
    throw err;
  }
}

function resolveSessionStoreDiscoveryState(
  cfg: PlayerOneConfig,
  env: NodeJS.ProcessEnv,
): {
  configuredTargets: SessionStoreTarget[];
  agentsRoots: string[];
} {
  const configuredTargets = resolveSessionStoreTargets(cfg, { allAgents: true }, { env });
  const agentsRoots = new Set<string>();
  for (const target of configuredTargets) {
    const agentsDir = resolveAgentsDirFromSessionStorePath(target.storePath);
    if (agentsDir) {
      agentsRoots.add(agentsDir);
    }
  }
  agentsRoots.add(path.join(resolveStateDir(env), "agents"));
  return {
    configuredTargets,
    agentsRoots: [...agentsRoots],
  };
}

function toDiscoveredSessionStoreTarget(sessionsDir: string, storePath: string): SessionStoreTarget | undefined {
  const dirName = path.basename(path.dirname(sessionsDir));
  const agentId = normalizeAgentId(dirName);
  if (shouldSkipDiscoveredAgentDirName(dirName, agentId)) {
    return undefined;
  }
  return {
    agentId,
    // Keep the actual on-disk store path so retired/manual agent dirs remain discoverable
    // even if their directory name no longer round-trips through normalizeAgentId().
    storePath,
  };
}

/**
 * Every agent's session store, discovered from config and the agents folder.
 *
 * Discovery is a readdir of the agents folder plus an lstat and a realpath per
 * agent (about 750 filesystem calls at 216 agent folders), and the gateway asks
 * for it on every group walk, listing and point lookup. So the answer is kept,
 * keyed by the stable inputs discovery actually reads (`session.store`, the
 * canonical configured agent ids, and the resolved state/home directories --
 * computed without touching disk, so fresh `loadConfig()` objects reuse the
 * cache while store/roster/env changes invalidate immediately), and reused
 * while nothing on disk it depends on can have moved:
 *
 *  - an agent folder added, removed or renamed changes its agents folder's
 *    stamp, which is checked with one stat per agents folder on every call;
 *  - a `sessions/` folder appearing inside an agent folder that already exists
 *    does not, so a session write under a namespace the answer does not hold
 *    drops it (`onSessionNamespaceWrite`), and the answer is never older than
 *    `TARGETS_CACHE_MAX_AGE_MS` in any case;
 *  - a stamp is trusted only once it is older than the filesystem's timestamp
 *    granularity, so two changes inside one tick cannot hide the second.
 *
 * Callers get their own array; the target objects are frozen and shared.
 */
export function resolveAllAgentSessionStoreTargetsSync(
  cfg: PlayerOneConfig,
  params: { env?: NodeJS.ProcessEnv } = {},
): SessionStoreTarget[] {
  const env = params.env ?? process.env;
  const now = Date.now();
  const configKey = buildTargetsConfigKey(cfg);
  const envKey = buildTargetsEnvKey(env);
  const state = resolveTargetsCacheState();
  const cached = state.cache;
  if (
    cached &&
    cached.configKey === configKey &&
    cached.envKey === envKey &&
    now - cached.builtAt < TARGETS_CACHE_MAX_AGE_MS &&
    cached.rootStamps.every((root) => root.stamp !== undefined && readAgentsRootStamp(root.path, now) === root.stamp)
  ) {
    return [...cached.targets];
  }
  const { configuredTargets, agentsRoots } = resolveSessionStoreDiscoveryState(cfg, env);
  // Stamped before the walk, so a change made during it shows on the next call.
  const rootStamps = agentsRoots.map((root) => ({ path: root, stamp: readAgentsRootStamp(root, now) }));
  const targets = discoverAllAgentSessionStoreTargetsSync(configuredTargets, agentsRoots).map((target) =>
    Object.freeze(target),
  );
  state.cache = {
    configKey,
    envKey,
    builtAt: now,
    rootStamps,
    namespaces: new Set(targets.map((target) => sessionStoreNamespace(target.storePath))),
    targets,
  };
  return [...targets];
}

const TARGETS_CACHE_MAX_AGE_MS = 60_000;
/** Directory timestamps move in kernel ticks; a stamp younger than this may still change unseen. */
const STAMP_SETTLE_MS = 2_000;

type TargetsCacheEntry = {
  /** Stable fingerprint of `cfg.session?.store` and `listAgentIds(cfg)`. */
  configKey: string;
  /** Resolved state and home dirs from `env` (sees in-place `process.env` mutations). */
  envKey: string;
  builtAt: number;
  rootStamps: Array<{ path: string; stamp: string | undefined }>;
  namespaces: ReadonlySet<string>;
  targets: readonly SessionStoreTarget[];
};

type TargetsCacheSingleton = {
  cache: TargetsCacheEntry | null;
  listenerRegistered: boolean;
};

// Shared via Symbol.for so core and the plugin-sdk jiti graph share one cache
// and one namespace-write invalidation listener.
const TARGETS_CACHE_SINGLETON_KEY = Symbol.for("player-one.config.session-store-targets-cache");

function resolveTargetsCacheState(): TargetsCacheSingleton {
  const state = resolveGlobalSingleton<TargetsCacheSingleton>(TARGETS_CACHE_SINGLETON_KEY, () => ({
    cache: null,
    listenerRegistered: false,
  }));
  if (!state.listenerRegistered) {
    state.listenerRegistered = true;
    onSessionNamespaceWrite((namespace) => {
      if (state.cache && !state.cache.namespaces.has(namespace)) {
        state.cache = null;
      }
    });
  }
  return state;
}

function buildTargetsConfigKey(cfg: PlayerOneConfig): string {
  return JSON.stringify([cfg.session?.store ?? null, listAgentIds(cfg)]);
}

function buildTargetsEnvKey(env: NodeJS.ProcessEnv): string {
  return `${resolveStateDir(env)}\0${resolveRequiredHomeDir(env, os.homedir)}`;
}

/** Drop the discovered-targets cache (tests, and callers that changed the agents folder out of band). */
export function clearSessionStoreTargetsCache(): void {
  resolveTargetsCacheState().cache = null;
}

/**
 * What identifies an agents folder's listing: its inode, link count and
 * change times. Undefined while the folder changed too recently to be sure a
 * further change would move the stamp; such an answer is never reused.
 */
function readAgentsRootStamp(agentsRoot: string, now: number): string | undefined {
  let stat: fsSync.Stats | undefined;
  try {
    stat = fsSync.statSync(agentsRoot, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
  if (!stat) {
    return "missing";
  }
  // Adding or removing an entry moves the folder's mtime; until that is older
  // than a tick, another change could leave the stamp as it is.
  if (now - stat.mtimeMs < STAMP_SETTLE_MS) {
    return undefined;
  }
  return `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function discoverAllAgentSessionStoreTargetsSync(
  configuredTargets: SessionStoreTarget[],
  agentsRoots: string[],
): SessionStoreTarget[] {
  const realAgentsRoots = new Map<string, string>();
  const getRealAgentsRoot = (agentsRoot: string): string | undefined => {
    const cached = realAgentsRoots.get(agentsRoot);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const realAgentsRoot = fsSync.realpathSync.native(agentsRoot);
      realAgentsRoots.set(agentsRoot, realAgentsRoot);
      return realAgentsRoot;
    } catch (err) {
      if (shouldSkipDiscoveryError(err)) {
        return undefined;
      }
      throw err;
    }
  };
  const validatedConfiguredTargets = configuredTargets.flatMap((target) => {
    const agentsRoot = resolveAgentsDirFromSessionStorePath(target.storePath);
    if (!agentsRoot) {
      return [target];
    }
    const realAgentsRoot = getRealAgentsRoot(agentsRoot);
    if (!realAgentsRoot) {
      return [];
    }
    const validatedStorePath = resolveValidatedDiscoveredStorePathSync({
      sessionsDir: path.dirname(target.storePath),
      agentsRoot,
      realAgentsRoot,
    });
    return validatedStorePath ? [{ ...target, storePath: validatedStorePath }] : [];
  });
  const discoveredTargets = agentsRoots.flatMap((agentsDir) => {
    try {
      const realAgentsRoot = getRealAgentsRoot(agentsDir);
      if (!realAgentsRoot) {
        return [];
      }
      return resolveAgentSessionDirsFromAgentsDirSync(agentsDir).flatMap((sessionsDir) => {
        const validatedStorePath = resolveValidatedDiscoveredStorePathSync({
          sessionsDir,
          agentsRoot: agentsDir,
          realAgentsRoot,
        });
        const target = validatedStorePath ? toDiscoveredSessionStoreTarget(sessionsDir, validatedStorePath) : undefined;
        return target ? [target] : [];
      });
    } catch (err) {
      if (shouldSkipDiscoveryError(err)) {
        return [];
      }
      throw err;
    }
  });
  return dedupeTargetsByStorePath([...validatedConfiguredTargets, ...discoveredTargets]);
}

/**
 * Cold-path target discovery that preserves every configured logical namespace
 * and reports filesystem failures instead of silently dropping them.
 */
export function resolveAllAgentSessionStoreTargetsSyncWithDiagnostics(
  cfg: PlayerOneConfig,
  params: { env?: NodeJS.ProcessEnv } = {},
): SessionStoreTargetDiscoveryResult {
  const env = params.env ?? process.env;
  const { configuredTargets, agentsRoots } = resolveSessionStoreDiscoveryState(cfg, env);
  const targets = new Map<string, SessionStoreTarget>();
  const issues: SessionStoreDiscoveryIssue[] = [];
  for (const target of configuredTargets) {
    targets.set(target.agentId, target);
  }

  const comparableStorePath = (storePath: string): string => {
    try {
      return fsSync.realpathSync.native(storePath);
    } catch {
      try {
        return path.join(fsSync.realpathSync.native(path.dirname(storePath)), path.basename(storePath));
      } catch {
        return path.resolve(storePath);
      }
    }
  };

  const recordFsIssue = (code: SessionStoreDiscoveryIssue["code"], error: unknown, agentId?: string): void => {
    const errno = (error as NodeJS.ErrnoException | undefined)?.code;
    issues.push({
      code,
      ...(typeof errno === "string" ? { errno } : {}),
      ...(agentId ? { agentId } : {}),
    });
  };

  for (const agentsRoot of agentsRoots) {
    let realAgentsRoot: string;
    try {
      realAgentsRoot = fsSync.realpathSync.native(agentsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        recordFsIssue("agents_root_unreadable", error);
      }
      continue;
    }

    let sessionsDirs: string[];
    try {
      sessionsDirs = resolveAgentSessionDirsFromAgentsDirSync(agentsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        recordFsIssue("agents_root_unreadable", error);
      }
      continue;
    }

    for (const sessionsDir of sessionsDirs) {
      const dirName = path.basename(path.dirname(sessionsDir));
      const agentId = normalizeAgentId(dirName);
      if (shouldSkipDiscoveredAgentDirName(dirName, agentId)) {
        issues.push({ code: "target_invalid" });
        continue;
      }
      let validatedStorePath: string | undefined;
      try {
        const storePath = path.join(sessionsDir, "sessions.json");
        try {
          const stat = fsSync.lstatSync(storePath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            issues.push({ code: "target_invalid", agentId });
            continue;
          }
          const realStorePath = fsSync.realpathSync.native(storePath);
          if (!isWithinRoot(realStorePath, realAgentsRoot)) {
            issues.push({ code: "target_invalid", agentId });
            continue;
          }
          validatedStorePath = realStorePath;
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            recordFsIssue("store_path_unreadable", error, agentId);
            continue;
          }
          try {
            const realSessionsDir = fsSync.realpathSync.native(sessionsDir);
            if (!isWithinRoot(realSessionsDir, realAgentsRoot)) {
              issues.push({ code: "target_invalid", agentId });
              continue;
            }
            validatedStorePath = path.join(realSessionsDir, "sessions.json");
          } catch (directoryError) {
            if ((directoryError as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
              recordFsIssue("store_path_unreadable", directoryError, agentId);
            }
            continue;
          }
        }
      } catch (error) {
        recordFsIssue("store_path_unreadable", error, agentId);
        continue;
      }
      if (!validatedStorePath) {
        continue;
      }
      const existing = targets.get(agentId);
      if (existing && comparableStorePath(existing.storePath) !== comparableStorePath(validatedStorePath)) {
        issues.push({ code: "target_invalid", agentId });
        continue;
      }
      targets.set(agentId, { agentId, storePath: validatedStorePath });
    }
  }

  return {
    targets: dedupeTargetsByStorePath(
      [...targets.values()].toSorted((left, right) => left.agentId.localeCompare(right.agentId)),
    ),
    issues: issues.toSorted((left, right) =>
      `${left.code}:${left.agentId ?? ""}:${left.errno ?? ""}`.localeCompare(
        `${right.code}:${right.agentId ?? ""}:${right.errno ?? ""}`,
      ),
    ),
  };
}

export async function resolveAllAgentSessionStoreTargets(
  cfg: PlayerOneConfig,
  params: { env?: NodeJS.ProcessEnv } = {},
): Promise<SessionStoreTarget[]> {
  const env = params.env ?? process.env;
  const { configuredTargets, agentsRoots } = resolveSessionStoreDiscoveryState(cfg, env);
  const realAgentsRoots = new Map<string, string>();
  const getRealAgentsRoot = async (agentsRoot: string): Promise<string | undefined> => {
    const cached = realAgentsRoots.get(agentsRoot);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const realAgentsRoot = await fs.realpath(agentsRoot);
      realAgentsRoots.set(agentsRoot, realAgentsRoot);
      return realAgentsRoot;
    } catch (err) {
      if (shouldSkipDiscoveryError(err)) {
        return undefined;
      }
      throw err;
    }
  };
  const validatedConfiguredTargets = (
    await Promise.all(
      configuredTargets.map(async (target) => {
        const agentsRoot = resolveAgentsDirFromSessionStorePath(target.storePath);
        if (!agentsRoot) {
          return target;
        }
        const realAgentsRoot = await getRealAgentsRoot(agentsRoot);
        if (!realAgentsRoot) {
          return undefined;
        }
        const validatedStorePath = await resolveValidatedDiscoveredStorePath({
          sessionsDir: path.dirname(target.storePath),
          agentsRoot,
          realAgentsRoot,
        });
        return validatedStorePath ? { ...target, storePath: validatedStorePath } : undefined;
      }),
    )
  ).filter((target): target is SessionStoreTarget => Boolean(target));

  const discoveredTargets = (
    await Promise.all(
      agentsRoots.map(async (agentsDir) => {
        try {
          const realAgentsRoot = await getRealAgentsRoot(agentsDir);
          if (!realAgentsRoot) {
            return [];
          }
          const sessionsDirs = await resolveAgentSessionDirsFromAgentsDir(agentsDir);
          return (
            await Promise.all(
              sessionsDirs.map(async (sessionsDir) => {
                const validatedStorePath = await resolveValidatedDiscoveredStorePath({
                  sessionsDir,
                  agentsRoot: agentsDir,
                  realAgentsRoot,
                });
                return validatedStorePath ? toDiscoveredSessionStoreTarget(sessionsDir, validatedStorePath) : undefined;
              }),
            )
          ).filter((target): target is SessionStoreTarget => Boolean(target));
        } catch (err) {
          if (shouldSkipDiscoveryError(err)) {
            return [];
          }
          throw err;
        }
      }),
    )
  ).flat();

  return dedupeTargetsByStorePath([...validatedConfiguredTargets, ...discoveredTargets]);
}

export function resolveSessionStoreTargets(
  cfg: PlayerOneConfig,
  opts: SessionStoreSelectionOptions,
  params: { env?: NodeJS.ProcessEnv } = {},
): SessionStoreTarget[] {
  const env = params.env ?? process.env;
  const hasAgent = Boolean(opts.agent?.trim());
  const allAgents = opts.allAgents === true;
  if (hasAgent && allAgents) {
    throw new Error("--agent and --all-agents cannot be used together");
  }
  if (opts.store && (hasAgent || allAgents)) {
    throw new Error("--store cannot be combined with --agent or --all-agents");
  }

  if (opts.store) {
    const defaultAgentId = resolveDefaultAgentId(cfg);
    return [
      {
        agentId: defaultAgentId,
        storePath: resolveStorePath(opts.store, { agentId: defaultAgentId, env }),
      },
    ];
  }

  if (allAgents) {
    const targets = listAgentIds(cfg).map((agentId) => ({
      agentId,
      storePath: resolveStorePath(cfg.session?.store, { agentId, env }),
    }));
    return dedupeTargetsByStorePath(targets);
  }

  if (hasAgent) {
    const knownAgents = listAgentIds(cfg);
    const requested = normalizeAgentId(opts.agent ?? "");
    if (!knownAgents.includes(requested)) {
      throw new Error(`Unknown agent id "${opts.agent}". Use "1p agents list" to see configured agents.`);
    }
    return [
      {
        agentId: requested,
        storePath: resolveStorePath(cfg.session?.store, { agentId: requested, env }),
      },
    ];
  }

  const defaultAgentId = resolveDefaultAgentId(cfg);
  return [
    {
      agentId: defaultAgentId,
      storePath: resolveStorePath(cfg.session?.store, { agentId: defaultAgentId, env }),
    },
  ];
}
