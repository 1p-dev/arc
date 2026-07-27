/**
 * Auth-profiles symlink management.
 *
 * All agent auth-profiles.json files are symlinked to a single canonical file
 * (agents/default/agent/auth-profiles.json). This ensures:
 *
 *   - All agents share the same OAuth credentials.
 *   - Token refresh by any agent updates every agent's view immediately.
 *   - No cross-file credential divergence (Anthropic rotates refresh tokens on
 *     every use, so separate copies go stale after one refresh).
 *
 * Call `ensureAuthProfileSymlinks()` from plugin startup. It is idempotent and
 * self-healing -- missing or broken symlinks are recreated on every boot.
 *
 * Call `ensureAuthProfileSymlink(dirPath)` when provisioning a new agent to
 * link it immediately.
 */

import * as fs from "fs";
import * as path from "path";
import { getCanonicalAuthDir, statePath } from "./openclaw-paths.js";
import {
  centraliseAuthProfileFile,
  normaliseCanonicalAuthProfileStore,
} from "../shared/filesystem-migrations.mjs";

const AUTH_PROFILE_FILENAME = "auth-profiles.json";

/** Marker (under the agents root) that the one-time single-store migration ran.
 * Bump the version suffix to force a fleet-wide re-run. */
const SINGLE_STORE_MARKER = ".auth-single-store-migrated-v1";

/**
 * The single canonical auth store is the SYSTEM DEFAULT. Opt out only with an
 * explicit `OPENCLAW_AUTH_SINGLE_STORE=0|false|off` (a safety kill-switch).
 * Mirrors the gateway's `authSingleStoreEnabled` gate
 * (`easyclaw/src/agents/auth-profiles/paths.ts`) so the plugin's symlink/
 * migration behaviour agrees with the gateway's path resolution.
 */
export function isAuthSingleStore(): boolean {
  const raw = process.env.OPENCLAW_AUTH_SINGLE_STORE?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/** Canonical auth-profiles.json -- the single source of truth. HOME-relative
 * by openclaw's design (see getCanonicalAuthDir docs). */
function canonicalPath(): string {
  return path.join(getCanonicalAuthDir(), AUTH_PROFILE_FILENAME);
}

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
export function ensureAuthProfileSymlinks(log?: { info(msg: string): void; warn(msg: string): void }): void {
  const agentsRoot = statePath("agents");

  // Make sure the canonical file exists.
  const target = canonicalPath();
  try {
    normaliseCanonicalAuthProfileStore(target);
  } catch (err) {
    log?.warn(
      `[auth-profiles-link] canonical store is unavailable; existing auth paths were left untouched: ${err}`,
    );
    return;
  }

  let linked = 0;
  let skipped = 0;

  try {
    const agents = fs.readdirSync(agentsRoot, { withFileTypes: true });
    for (const entry of agents) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      // Check both <agent>/ and <agent>/agent/ subdirectories.
      for (const sub of ["", "agent"]) {
        const dir = sub
          ? path.join(agentsRoot, entry.name, sub)
          : path.join(agentsRoot, entry.name);

        const filePath = path.join(dir, AUTH_PROFILE_FILENAME);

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
          if (!fs.existsSync(dir)) continue;
        }

        try {
          ensureAuthProfileSymlink(dir);
          linked++;
        } catch (err) {
          log?.warn(`[auth-profiles-link] failed to symlink ${filePath}: ${err}`);
        }
      }
    }
  } catch {
    // agentsRoot doesn't exist yet -- nothing to do.
  }

  if (linked > 0 || log) {
    log?.info(`[auth-profiles-link] ${linked} file(s) symlinked, ${skipped} already linked (canonical: ${target})`);
  }
}

/**
 * ONE-TIME migration of an old (symlink-centralised) install to the single
 * canonical auth store. Folds every per-agent `auth-profiles.json` into the
 * canonical, verifies the write, then replaces that file with a symlink. Any
 * unreadable store is left intact and prevents the marker, so the migration
 * retries next boot instead of declaring a partial run complete.
 */
export function migrateAuthProfilesToSingleStore(log?: {
  info(msg: string): void;
  warn(msg: string): void;
}): void {
  const agentsRoot = statePath("agents");
  const marker = path.join(agentsRoot, SINGLE_STORE_MARKER);
  try {
    if (fs.existsSync(marker)) return; // already migrated -- never sweep every boot
  } catch {
    // fall through and attempt the migration
  }

  const target = canonicalPath();
  try {
    normaliseCanonicalAuthProfileStore(target);
  } catch (err) {
    log?.warn(`[auth-single-store] canonical store is unreadable; migration deferred: ${err}`);
    return;
  }

  let mergedStores = 0;
  let failedStores = 0;
  let collisions = 0;
  try {
    const agents = fs.readdirSync(agentsRoot, { withFileTypes: true });
    for (const entry of agents) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      for (const sub of ["", "agent"]) {
        const dir = sub
          ? path.join(agentsRoot, entry.name, sub)
          : path.join(agentsRoot, entry.name);
        const filePath = path.join(dir, AUTH_PROFILE_FILENAME);
        if (path.resolve(filePath) === path.resolve(target)) continue;
        try {
          const stat = fs.lstatSync(filePath);
          if (!stat.isFile() && !stat.isSymbolicLink()) continue;
          const result = centraliseAuthProfileFile(filePath, target);
          if (result.status === "merged-and-linked") mergedStores++;
          collisions += result.collisions.length;
        } catch (err: unknown) {
          if (isMissingPathError(err)) continue;
          failedStores++;
          log?.warn(`[auth-single-store] kept ${filePath} untouched; migration will retry: ${err}`);
        }
      }
    }
  } catch (err) {
    if (!isMissingPathError(err)) {
      log?.warn(`[auth-single-store] could not enumerate ${agentsRoot}; migration will retry: ${err}`);
      failedStores++;
    }
  }

  if (failedStores > 0) {
    log?.warn(
      `[auth-single-store] migration incomplete: ${failedStores} store(s) were left intact; marker not written`,
    );
    return;
  }

  try {
    fs.writeFileSync(marker, `migrated ${new Date().toISOString()}\n`, "utf-8");
  } catch (err) {
    log?.warn(
      `[auth-single-store] migration done but marker write failed (will retry next boot): ${err}`,
    );
    return;
  }
  log?.info(
    `[auth-single-store] migrated to canonical store: merged ${mergedStores} per-agent store(s), preserved ${collisions} collision(s); marker written (won't re-run)`,
  );
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
