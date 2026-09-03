import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { withAuthStoreTransactionLock } from "./auth-store-transaction-lock.js";
import { AUTH_STORE_LOCK_OPTIONS } from "./constants.js";

function compareLockIdentity(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The alias-free identity of one auth store, whether or not the file exists.
 *
 * `fs.realpathSync` answers only for a path that is already there, and a
 * per-agent `auth-profiles.json` is routinely absent (single-store agents keep
 * no copy of their own). Falling back to the raw string then makes two
 * spellings of the SAME file two identities: on an instance carrying both
 * config-home names, `<home>/.openclaw/agents/<id>/agent/auth-profiles.json`
 * and `<home>/.easy/agents/<id>/agent/auth-profiles.json` are one file behind
 * a directory symlink, and the boot migration locks them one inside the other.
 * The inner acquisition then waits on the SQLite lock the outer one already
 * holds and the migration times out against itself (mai, 2026-09-03).
 *
 * Resolving through the nearest EXISTING ancestor gives the same answer as
 * `realpath` for a file that is there and the right answer for one that is not.
 */
function resolveAuthProfileStorePathIdentity(authPath: string): string {
  try {
    return resolvePathViaExistingAncestorSync(authPath);
  } catch {
    return authPath;
  }
}

function buildAuthProfileStoreLockPlan(authPaths: readonly string[]): string[] {
  const identities = new Set<string>();
  for (const candidate of authPaths) {
    if (!path.isAbsolute(candidate)) {
      throw new Error(`auth profile store lock path must be absolute: ${candidate}`);
    }
    const authPath = path.normalize(candidate);
    identities.add(resolveAuthProfileStorePathIdentity(authPath));
  }
  return [...identities].toSorted(compareLockIdentity);
}

async function withResolvedIdentityLocks<T>(params: {
  identities: readonly string[];
  index?: number;
  task: () => Promise<T>;
}): Promise<T> {
  const index = params.index ?? 0;
  const identity = params.identities[index];
  if (!identity) {
    return await params.task();
  }
  return await withAuthStoreTransactionLock({
    canonicalAuthPath: identity,
    options: AUTH_STORE_LOCK_OPTIONS,
    task: async () =>
      await withResolvedIdentityLocks({
        identities: params.identities,
        index: index + 1,
        task: params.task,
      }),
  });
}

/**
 * Lock a filesystem auth migration across every source path and canonical target.
 *
 * Real-path identity resolution deduplicates symlink aliases. Every auth-store
 * writer uses the same SQLite transaction lock, and stable ordering prevents
 * two multi-store operations from deadlocking.
 */
export async function withAuthProfileStorePathLocks<T>(params: {
  authPaths: readonly string[];
  task: () => Promise<T>;
}): Promise<T> {
  const identities = buildAuthProfileStoreLockPlan(params.authPaths);
  if (identities.length === 0) {
    throw new Error("at least one auth profile store path is required");
  }
  return await withResolvedIdentityLocks({
    identities,
    task: params.task,
  });
}

export const __testing = {
  buildAuthProfileStoreLockPlan,
};
