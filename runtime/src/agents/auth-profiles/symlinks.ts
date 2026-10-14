/**
 * Auth-profiles symlink management.
 *
 * All agent auth-profiles.json files are symlinked to a single canonical file
 * (agents/default/agent/auth-profiles.json). This ensures:
 *
 *   - All agents share the same OAuth credentials.
 *   - Token refresh by any agent updates every agent's view immediately.
 *   - No cross-file credential divergence when a provider rotates credentials
 *     during refresh.
 *
 * Call `ensureAuthProfileSymlinks()` from plugin startup. It is idempotent and
 * self-healing -- missing or broken symlinks are recreated on every boot.
 *
 * Call `ensureAuthProfileSymlink(dirPath)` when provisioning a new agent to
 * link it immediately.
 */

import * as fs from "fs";
import * as path from "path";
import {
  isAuthSingleStoreConfigured as gatewayAuthSingleStoreConfigured,
  isAuthSingleStoreEnabled,
} from "player-one/plugin-sdk/provider-auth";
import {
  playerOneConfigHomePath as configHomePath,
  playerOneStatePath as statePath,
  resolvePlayerOneCanonicalAuthDir,
} from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import {
  centraliseAuthProfileFile,
  normaliseCanonicalAuthProfileStore,
  reconcileCanonicalAuthProfileStore,
} from "../../migrations/filesystem-migrations.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { resolveAgentDir } from "../agent-scope.js";

/** The plugin reached this through the seam's zero-arg alias; keep the shape. */
const getCanonicalAuthDir = (): string => resolvePlayerOneCanonicalAuthDir();

const AUTH_PROFILE_FILENAME = "auth-profiles.json";

type AuthProfileStoreDiscoveryDependencies = {
  loadConfig: typeof loadConfig;
  resolveAgentDir: typeof resolveAgentDir;
};

const defaultDiscoveryDependencies: AuthProfileStoreDiscoveryDependencies = {
  loadConfig,
  resolveAgentDir,
};

/** Marker (under the agents root) that the initial single-store migration completed.
 * Bump the version suffix to force a fleet-wide re-run. */
const SINGLE_STORE_MARKER = ".auth-single-store-migrated-v1";

/**
 * The single canonical auth store is the SYSTEM DEFAULT. This is the runtime's
 * active safety decision, not merely the env intent: a divergent state store
 * keeps it false until the locked boot migration has completed.
 */
export function isAuthSingleStore(): boolean {
  return isAuthSingleStoreEnabled();
}

/** Whether boot should converge stores into the canonical path rather than legacy mode. */
export function isAuthSingleStoreConfigured(): boolean {
  return gatewayAuthSingleStoreConfigured();
}

/** Canonical auth-profiles.json -- the single source of truth. HOME-relative
 * by Player One's design (see getCanonicalAuthDir docs). */
function canonicalPath(): string {
  return path.join(getCanonicalAuthDir(), AUTH_PROFILE_FILENAME);
}

/**
 * Snapshot every auth-store path the boot migration may touch.
 *
 * Missing files are included when their agent directory exists because a
 * same-process writer can create that exact path while boot is centralising the
 * rest of the store set.
 */
export function discoverAuthProfileStorePaths(
  dependencyOverrides: Partial<AuthProfileStoreDiscoveryDependencies> = {},
): string[] {
  const dependencies = { ...defaultDiscoveryDependencies, ...dependencyOverrides };
  const paths = new Set<string>([path.resolve(canonicalPath())]);

  // Configured agentDir overrides may live anywhere on the machine, outside
  // both conventional agent trees. Load the runtime's composed, normalized
  // config so per-agent agent.json registrations and `~` paths resolve exactly
  // as runtime resolves them. Any config read/validation failure propagates:
  // silently omitting one configured store would make single-store enablement
  // orphan its credentials.
  const config = dependencies.loadConfig();
  const configuredAgents = config.agents?.list;
  if (configuredAgents !== undefined && !Array.isArray(configuredAgents)) {
    throw new Error("configured agents list is not readable");
  }
  for (const entry of configuredAgents ?? []) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const configuredAgentDir = entry.agentDir;
    if (typeof configuredAgentDir !== "string" || !configuredAgentDir.trim()) {
      continue;
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error("configured agentDir entry has no agent id");
    }
    const resolvedAgentDir = dependencies.resolveAgentDir(config, entry.id);
    if (!resolvedAgentDir.trim()) {
      throw new Error(`configured agentDir for ${entry.id} resolved to an empty path`);
    }
    // Runtime auth stores use the configured directory itself. Older pi-agent
    // layouts used a nested `agent/` directory; scan both so an upgrade cannot
    // leave the legacy copy behind when the custom root is external.
    paths.add(path.resolve(resolvedAgentDir, AUTH_PROFILE_FILENAME));
    paths.add(path.resolve(resolvedAgentDir, "agent", AUTH_PROFILE_FILENAME));
  }

  const roots: Array<{ agentsRoot: string; subdirs: readonly string[] }> = [
    // Docker/runtime state agents use the nested `agent/` store.
    { agentsRoot: statePath("agents"), subdirs: ["agent"] },
    // Gateway/config-home agents have existed in both layouts.
    { agentsRoot: configHomePath("agents"), subdirs: ["", "agent"] },
  ];
  for (const { agentsRoot, subdirs } of roots) {
    try {
      const agents = fs.readdirSync(agentsRoot, { withFileTypes: true });
      for (const entry of agents) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) {
          continue;
        }
        for (const sub of subdirs) {
          const dir = sub ? path.join(agentsRoot, entry.name, sub) : path.join(agentsRoot, entry.name);
          try {
            fs.lstatSync(dir);
          } catch (error) {
            if (isMissingPathError(error)) {
              continue;
            }
            // Keep unreadable candidates in the snapshot. The locked migration
            // must fail closed on them instead of writing its completion marker
            // after silently omitting a possible credential store.
          }
          paths.add(path.resolve(dir, AUTH_PROFILE_FILENAME));
        }
      }
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      // A missing tree has no source stores. The canonical target remains in
      // the snapshot, and the other root is still inspected independently.
    }
  }
  return [...paths].toSorted();
}

export type AuthProfileFilesystemPreparationResult =
  | { status: "complete" }
  | {
      status: "deferred";
      reason: "canonical_unavailable" | "source_unavailable" | "marker_unavailable";
      failedStores?: number;
    };

/**
 * Ensure that `dirPath/auth-profiles.json` is a symlink to the canonical file.
 *
 * If a regular file exists at the path, any profiles not already in the
 * canonical file are merged in before replacing the file with a symlink.
 */
export function ensureAuthProfileSymlink(dirPath: string): void {
  const target = canonicalPath();
  const linkPath = path.join(dirPath, AUTH_PROFILE_FILENAME);
  normaliseCanonicalAuthProfileStore(target);
  centraliseAuthProfileFile(linkPath, target);
}

/**
 * Ensure ALL auth-profiles.json files across every agent directory are
 * symlinked to the canonical file. Run on plugin startup.
 */
export function ensureAuthProfileSymlinks(
  log?: { info(msg: string): void; warn(msg: string): void },
  authPaths: readonly string[] = discoverAuthProfileStorePaths(),
): AuthProfileFilesystemPreparationResult {
  // Make sure the canonical file exists.
  const target = canonicalPath();
  try {
    normaliseCanonicalAuthProfileStore(target);
  } catch (err) {
    log?.warn(
      `[auth-profiles-link] canonical store is unavailable; existing auth paths were left untouched: ${textFromUnknown(err)}`,
    );
    return { status: "deferred", reason: "canonical_unavailable" };
  }

  let linked = 0;
  let skipped = 0;
  let failed = 0;
  const targetPath = path.resolve(target);
  for (const candidate of authPaths) {
    const filePath = path.resolve(candidate);
    if (filePath === targetPath) {
      continue;
    }
    const dir = path.dirname(filePath);

    // Skip if it's already a correct symlink.
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.realpathSync(filePath);
        if (linkTarget === fs.realpathSync(target)) {
          skipped++;
          continue;
        }
      }
    } catch {
      // File doesn't exist -- only create a symlink if the directory exists.
      if (!fs.existsSync(dir)) {
        continue;
      }
    }

    try {
      ensureAuthProfileSymlink(dir);
      linked++;
    } catch (err) {
      failed++;
      log?.warn(`[auth-profiles-link] failed to symlink ${filePath}: ${textFromUnknown(err)}`);
    }
  }

  if (linked > 0 || log) {
    log?.info(`[auth-profiles-link] ${linked} file(s) symlinked, ${skipped} already linked (canonical: ${target})`);
  }
  if (failed > 0) {
    return { status: "deferred", reason: "source_unavailable", failedStores: failed };
  }
  return { status: "complete" };
}

/**
 * Migrate a symlink-centralised install to the single canonical auth store.
 * Every boot verifies the current path set because the completion marker does
 * not prove that later agent provisioning left no additional store. Any
 * unreadable store is left intact and prevents success, so health waits for the
 * next clean boot.
 */
export function migrateAuthProfilesToSingleStore(
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
  },
  authPaths: readonly string[] = discoverAuthProfileStorePaths(),
): AuthProfileFilesystemPreparationResult {
  const agentsRoot = statePath("agents");
  const marker = path.join(agentsRoot, SINGLE_STORE_MARKER);
  let markerExists = false;
  try {
    markerExists = fs.existsSync(marker);
  } catch {
    // Fall through and attempt the migration. A later marker write remains the
    // explicit completion check.
  }

  const target = canonicalPath();
  try {
    normaliseCanonicalAuthProfileStore(target);
  } catch (err) {
    log?.warn(`[auth-single-store] canonical store is unreadable; migration deferred: ${textFromUnknown(err)}`);
    return { status: "deferred", reason: "canonical_unavailable" };
  }

  let mergedStores = 0;
  let failedStores = 0;
  let collisions = 0;
  for (const candidate of authPaths) {
    const filePath = path.resolve(candidate);
    if (filePath === path.resolve(target)) {
      continue;
    }
    try {
      fs.lstatSync(filePath);
      const result = centraliseAuthProfileFile(filePath, target);
      if (result.status === "merged-and-linked") {
        mergedStores++;
      }
      collisions += result.collisions.length;
      // Say which store held a removal we declined to import, and for what.
      // Dropping it silently is how a credential goes missing without a trace
      // (#543); the operator's own removal of a still-absent account is
      // unaffected and stays enforced.
      if (result.supersededTombstones.length > 0) {
        log?.info(
          `[auth-single-store] ${filePath} carried ${result.supersededTombstones.length} removal(s) superseded by a reconnected credential; kept the credential: ${result.supersededTombstones.join(", ")}`,
        );
      }
    } catch (err: unknown) {
      if (isMissingPathError(err)) {
        continue;
      }
      failedStores++;
      log?.warn(`[auth-single-store] kept ${filePath} untouched; migration will retry: ${textFromUnknown(err)}`);
    }
  }

  if (failedStores > 0) {
    log?.warn(
      `[auth-single-store] migration incomplete: ${failedStores} store(s) were left intact; marker not written`,
    );
    return { status: "deferred", reason: "source_unavailable", failedStores };
  }

  try {
    reconcileCanonicalAuthProfileStore(target);
  } catch (err) {
    log?.warn(`[auth-single-store] canonical metadata reconciliation deferred: ${textFromUnknown(err)}`);
    return { status: "deferred", reason: "canonical_unavailable" };
  }

  if (markerExists) {
    log?.info(
      `[auth-single-store] canonical store verified: merged ${mergedStores} additional source store(s), preserved ${collisions} collision(s); marker already present`,
    );
    return { status: "complete" };
  }
  try {
    fs.mkdirSync(agentsRoot, { recursive: true });
    fs.writeFileSync(marker, `migrated ${new Date().toISOString()}\n`, "utf-8");
  } catch (err) {
    log?.warn(
      `[auth-single-store] migration done but marker write failed (will retry next boot): ${textFromUnknown(err)}`,
    );
    return { status: "deferred", reason: "marker_unavailable" };
  }
  log?.info(
    `[auth-single-store] migrated to canonical store: merged ${mergedStores} per-agent store(s), preserved ${collisions} collision(s); marker written`,
  );
  return { status: "complete" };
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
