/**
 * Registering a connected profile in runtime config, and flushing what caches
 * the old config.
 *
 * RAW WRITER. The canonical config goes through `mutateConfigFile` -- locked,
 * CAS-checked, with a live snapshot refresh -- and legacy copies
 * (`clawdbot.json`, a secondary state dir) get a raw `writeLegacyConfigCopySync`,
 * because they are not the runtime's live file and the lock machinery does not
 * apply to them. `configFilesAlias` is what keeps those two apart: it compares
 * dev+ino and then realpath, so a legacy path that is really the canonical file
 * behind a symlink is excluded from the raw loop rather than clobbering the
 * live config behind the lock. The config-writer ratchet pins exactly that.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolvePlayerOneConfigPath as getConfigPath } from "../../canon/paths.js";
import { writeLegacyConfigCopySync } from "../../config/legacy-config-copy.js";
import { SKIP_WRITE, mutateConfigFile } from "../../config/mutate.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { Logger } from "./account-identity.js";
import { findConfigFiles } from "./onboard-status.js";

function configFilesAlias(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left, { bigint: true });
    const rightStat = fs.statSync(right, { bigint: true });
    const { dev: leftDev, ino: leftIno } = leftStat;
    const { dev: rightDev, ino: rightIno } = rightStat;
    if (leftDev === rightDev && leftIno === rightIno) {
      return true;
    }
  } catch {
    // Fall through to path identity when one side is absent or unreadable.
  }
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

export function findLegacyConfigFiles(stateDir: string, canonicalPath: string): string[] {
  return findConfigFiles(stateDir).filter((configPath) => !configFilesAlias(configPath, canonicalPath));
}

/**
 * Patch runtime config to register an auth profile.
 *
 * Returns true if the config was actually changed (i.e. a restart is needed),
 * false if the profile already existed.
 */
export async function patchGatewayConfig(
  stateDir: string,
  profileId: string,
  provider: string,
  mode: "token" | "oauth" | "api_key",
  log: Logger,
): Promise<boolean> {
  let changed = false;

  // Canonical config: locked write with a runtime snapshot refresh (#139).
  // The raw write this replaces was invisible to the running runtime, and the
  // runtime's next own config write could silently revert a just-connected
  // credential's profile entry.
  const canonicalPath = getConfigPath();
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        if (!config.auth) {
          config.auth = {};
        }
        if (!config.auth.profiles) {
          config.auth.profiles = {};
        }
        const existing = config.auth.profiles[profileId];
        if (existing && existing.provider === provider && existing.mode === mode) {
          return SKIP_WRITE;
        }
        config.auth.profiles[profileId] = { provider, mode };
        return true;
      },
      { label: "auth-profile-register" },
    );
    if (outcome !== SKIP_WRITE) {
      log.info(`Patched ${path.basename(canonicalPath)} with auth profile ${profileId}`);
      changed = true;
    } else {
      log.info(`${path.basename(canonicalPath)} already has auth profile ${profileId}, skipping`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if ((err as { persisted?: unknown } | null)?.persisted === true) {
      // Soft success per the config-write contract: the file WAS written, the
      // live snapshot just failed to refresh. changed=true keeps the caller's
      // cache flush/restart firing -- which is exactly the heal for this state.
      log.warn(`Auth profile ${profileId} written but live refresh failed; flush/restart will pick it up: ${msg}`);
      changed = true;
    } else {
      log.warn(`Failed to patch ${path.basename(canonicalPath)}: ${msg}`);
    }
  }

  // Legacy copies (clawdbot.json / a secondary state dir): best-effort raw
  // writes as before -- they are not the runtime's live config file, so the
  // lock/snapshot machinery does not apply to them.
  for (const configPath of findLegacyConfigFiles(stateDir, canonicalPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      const config = JSON.parse(raw);

      let fileChanged = false;

      // Add auth profile entry (skip if already present with same values).
      if (!config.auth) {
        config.auth = {};
      }
      if (!config.auth.profiles) {
        config.auth.profiles = {};
      }
      const existing = config.auth.profiles[profileId];
      if (!existing || existing.provider !== provider || existing.mode !== mode) {
        config.auth.profiles[profileId] = { provider, mode };
        fileChanged = true;
      }

      if (fileChanged) {
        writeLegacyConfigCopySync(configPath, config);
        log.info(`Patched ${path.basename(configPath)} with auth profile ${profileId}`);
        changed = true;
      }
    } catch (err) {
      log.warn(`Failed to patch ${path.basename(configPath)}: ${textFromUnknown(err)}`);
    }
  }
  return changed;
}

/**
 * Flush the runtime model/provider caches so the just-written auth profile is
 * picked up on the next request. Sends SIGUSR2 -- the lightweight in-process
 * cache flush handled in Player One run-loop.ts -- NOT SIGUSR1, which re-execs
 * the whole runtime (warm-up, dropped in-flight work). Every caller here is an
 * auth-write path (connect / re-auth / refresh / remove) that only needs the
 * auth snapshot cache cleared, so a flush is sufficient and far less
 * disruptive than a restart. The flush clears auth snapshots synchronously, so
 * unlike the deferred SIGUSR1 restart it can't leave a stale-token window.
 */
export function flushAuthCaches(log: Logger): void {
  try {
    process.kill(process.pid, "SIGUSR2");
  } catch (err) {
    log.warn(`Failed to send SIGUSR2: ${textFromUnknown(err)}`);
  }
}
