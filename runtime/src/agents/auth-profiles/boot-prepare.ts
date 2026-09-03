import { withAuthProfileStorePathLocks } from "./auth-profile-store-path-lock.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import {
  discoverAuthProfileStorePaths,
  ensureAuthProfileSymlinks,
  isAuthSingleStoreConfigured,
  migrateAuthProfilesToSingleStore,
} from "./symlinks.js";

type Logger = {
  info(msg: string): void;
  warn(msg: string): void;
};

type AuthProfilesBootDependencies = {
  withAuthProfileStorePathLocks: typeof withAuthProfileStorePathLocks;
  discoverAuthProfileStorePaths: typeof discoverAuthProfileStorePaths;
  isAuthSingleStoreConfigured: typeof isAuthSingleStoreConfigured;
  recheckAuthSingleStoreEnabled: typeof recheckAuthSingleStoreEnabled;
  migrateAuthProfilesToSingleStore: typeof migrateAuthProfilesToSingleStore;
  ensureAuthProfileSymlinks: typeof ensureAuthProfileSymlinks;
};

const defaultDependencies: AuthProfilesBootDependencies = {
  withAuthProfileStorePathLocks,
  discoverAuthProfileStorePaths,
  isAuthSingleStoreConfigured,
  recheckAuthSingleStoreEnabled,
  migrateAuthProfilesToSingleStore,
  ensureAuthProfileSymlinks,
};

const MAX_AUTH_PROFILE_PATH_DISCOVERY_ATTEMPTS = 4;

type PreparationAttempt =
  | { status: "complete" }
  | { status: "retry"; authPaths: string[] }
  | { status: "deferred"; reason: string };

/**
 * Finish the auth-store filesystem migration while holding every source-store
 * identity and the canonical target in a stable order.
 *
 * The existing migration callbacks are synchronous, so no same-process writer
 * can interleave between their source read, merge, write, and symlink steps.
 */
export async function prepareAuthProfilesForBoot(params: {
  logger: Logger;
  dependencies?: Partial<AuthProfilesBootDependencies>;
  afterPreparation?: () => void;
}): Promise<"single-store" | "symlinks"> {
  const dependencies = { ...defaultDependencies, ...params.dependencies };
  const mode = dependencies.isAuthSingleStoreConfigured() ? "single-store" : "symlinks";

  let authPaths = dependencies.discoverAuthProfileStorePaths();
  for (let attempt = 0; attempt < MAX_AUTH_PROFILE_PATH_DISCOVERY_ATTEMPTS; attempt += 1) {
    const result: PreparationAttempt = await dependencies.withAuthProfileStorePathLocks({
      authPaths,
      task: async () => {
        const latestPaths = dependencies.discoverAuthProfileStorePaths();
        const lockedPaths = new Set(authPaths);
        const newPaths = latestPaths.filter((candidate) => !lockedPaths.has(candidate));
        if (newPaths.length > 0) {
          return {
            status: "retry",
            authPaths: [...new Set([...authPaths, ...newPaths])].toSorted(),
          };
        }
        const prepared =
          mode === "single-store"
            ? dependencies.migrateAuthProfilesToSingleStore(params.logger, authPaths)
            : dependencies.ensureAuthProfileSymlinks(params.logger, authPaths);
        if (prepared.status !== "complete") {
          return { status: "deferred", reason: prepared.reason };
        }
        const finalPaths = dependencies.discoverAuthProfileStorePaths();
        const latePaths = finalPaths.filter((candidate) => !lockedPaths.has(candidate));
        if (latePaths.length > 0) {
          return {
            status: "retry",
            authPaths: [...new Set([...authPaths, ...latePaths])].toSorted(),
          };
        }
        if (mode === "single-store" && !dependencies.recheckAuthSingleStoreEnabled()) {
          return { status: "deferred", reason: "gateway_single_store_deferred" };
        }
        return { status: "complete" };
      },
    });
    if (result.status === "complete") {
      params.afterPreparation?.();
      return mode;
    }
    if (result.status === "deferred") {
      throw new Error(`auth profile preparation deferred: ${result.reason}`);
    }
    authPaths = result.authPaths;
  }
  throw new Error("auth profile store paths kept changing during locked boot migration");
}
