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

const AUTH_PROFILE_FILENAME = "auth-profiles.json";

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

  // Don't link the canonical file to itself.
  try {
    if (fs.realpathSync(linkPath) === fs.realpathSync(target)) return;
  } catch {
    // One or both paths don't exist yet -- continue.
  }

  // If a real file exists, merge its profiles into the canonical file first.
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isFile()) {
      mergeIntoCanonical(linkPath, target);
    }
    // Remove the existing file or broken symlink.
    fs.unlinkSync(linkPath);
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }

  // Ensure parent directory exists.
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });

  // Create the symlink.
  fs.symlinkSync(target, linkPath);
}

/**
 * Ensure ALL auth-profiles.json files across every agent directory are
 * symlinked to the canonical file. Run on plugin startup.
 */
export function ensureAuthProfileSymlinks(log?: { info(msg: string): void; warn(msg: string): void }): void {
  const agentsRoot = statePath("agents");

  // Make sure the canonical file exists.
  const target = canonicalPath();
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ version: 1, profiles: {} }, null, 2) + "\n", "utf-8");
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

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function mergeIntoCanonical(sourcePath: string, canonicalFilePath: string): void {
  try {
    const source = JSON.parse(fs.readFileSync(sourcePath, "utf-8"));
    const canonical = JSON.parse(fs.readFileSync(canonicalFilePath, "utf-8"));

    let changed = false;
    for (const [profileId, cred] of Object.entries(source.profiles ?? {})) {
      const existing = canonical.profiles?.[profileId] as Record<string, unknown> | undefined;
      if (!existing) {
        canonical.profiles[profileId] = cred;
        changed = true;
      } else if (
        typeof cred === "object" && cred !== null &&
        (cred as Record<string, unknown>).type === "oauth" &&
        typeof (cred as Record<string, unknown>).expires === "number" &&
        (cred as Record<string, unknown>).expires! > (existing.expires ?? 0)
      ) {
        // Keep the newer OAuth credential.
        canonical.profiles[profileId] = cred;
        changed = true;
      }
    }

    if (changed) {
      fs.writeFileSync(canonicalFilePath, JSON.stringify(canonical, null, 2) + "\n", "utf-8");
    }
  } catch {
    // Best effort -- don't block symlink creation if merge fails.
  }
}
