import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { resolveUserPath } from "../../utils.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { AUTH_PROFILE_FILENAME, LEGACY_AUTH_FILENAME, log } from "./constants.js";

/**
 * The auth store's CANONICAL path: HOME-relative
 * (`$HOME/.1p/agents/default/agent/auth-profiles.json`), independent of
 * `PLAYER_ONE_STATE_DIR`. The dir is the canon's (`canon/paths.ts`); every
 * agent's per-agent `auth-profiles.json` symlinks to this file. Reading and
 * writing this one file directly (no symlink, no per-agent copy) is the
 * single-store end state.
 */
export function resolveCanonicalAuthStorePath(): string {
  return path.join(resolvePlayerOneCanonicalAuthDir(), AUTH_PROFILE_FILENAME);
}

// One-time, per-process decision: should EVERY agent's auth read/write resolve
// the single canonical store? This is the SYSTEM DEFAULT -- opt out only with an
// explicit `PLAYER_ONE_AUTH_SINGLE_STORE=0|false|off` (a safety kill-switch). The
// dangerous part is that the runtime reads state-dir-relative while the canonical
// is HOME-relative, so on k8s the per-agent symlink is the ONLY bridge. So even
// as the default we centralise ONLY when it is provably safe: the runtime default
// path already IS the canonical, OR no state-dir copy exists, OR the state-dir
// path is a symlink resolving onto the canonical (bridge intact). If a DIVERGENT
// real file sits at the state-dir path, we DEFER centralisation (it would orphan
// that file's credentials) until the one-time migration merges it into the
// canonical -- after which this resolves canonical-authoritative.
let singleStoreDecision: boolean | null = null;

/** Whether the operator has left the single-store default enabled. */
export function isAuthSingleStoreConfigured(): boolean {
  const raw = process.env.PLAYER_ONE_AUTH_SINGLE_STORE?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/** Whether single-store resolution is both configured and currently safe. */
export function isAuthSingleStoreEnabled(): boolean {
  if (singleStoreDecision !== null) {
    return singleStoreDecision;
  }
  if (!isAuthSingleStoreConfigured()) {
    singleStoreDecision = false;
    log.info("auth single-store disabled by PLAYER_ONE_AUTH_SINGLE_STORE opt-out; using per-agent resolution");
    return false;
  }
  try {
    const canonical = resolveCanonicalAuthStorePath();
    const stateDefault = path.join(resolveUserPath(resolvePlayerOneCodingAgentDir()), AUTH_PROFILE_FILENAME);
    const stateExists = fs.existsSync(stateDefault);
    const canonicalExists = fs.existsSync(canonical);
    if (path.resolve(stateDefault) === path.resolve(canonical)) {
      // The runtime's default path already IS the canonical (already collapsed).
      singleStoreDecision = true;
    } else if (!stateExists) {
      // No state-dir copy: the canonical is authoritative (fresh install, or one
      // whose per-agent copies were already cleaned up by the migration).
      singleStoreDecision = true;
    } else if (canonicalExists && fs.realpathSync(stateDefault) === fs.realpathSync(canonical)) {
      // The state-dir path is a symlink resolving onto the canonical: bridge intact.
      singleStoreDecision = true;
    } else {
      // The state-dir path is a DIVERGENT real file (or the canonical is missing
      // while the state-dir copy holds data). Do NOT centralise yet -- it would
      // orphan that file's credentials. The one-time migration merges it into the
      // canonical, after which the branches above engage single-store.
      singleStoreDecision = false;
      log.warn(
        "auth single-store deferred: the state-dir auth path is a divergent real file; staying on per-agent resolution until the one-time migration merges it into the canonical",
        { stateDefault, canonical },
      );
    }
  } catch (err) {
    singleStoreDecision = false;
    log.warn("auth single-store guard check failed; staying on per-agent resolution", {
      error: String(err),
    });
  }
  if (singleStoreDecision) {
    log.info("auth single-store ENABLED: every agent resolves the one canonical auth store", {
      canonical: resolveCanonicalAuthStorePath(),
    });
  }
  return singleStoreDecision;
}

/**
 * Re-evaluate the safety guard after the locked one-time filesystem migration.
 *
 * The runtime deliberately caches its normal path-resolution decision. The
 * boot migration is the one operation that can safely change the underlying
 * path topology, so it must explicitly invalidate and verify that decision
 * before plugin work starts using the canonical store.
 */
export function recheckAuthSingleStoreEnabled(): boolean {
  singleStoreDecision = null;
  return isAuthSingleStoreEnabled();
}

export function resolveAuthStorePath(agentDir?: string): string {
  if (isAuthSingleStoreEnabled()) {
    return resolveCanonicalAuthStorePath();
  }
  const resolved = resolveUserPath(agentDir ?? resolvePlayerOneCodingAgentDir());
  return path.join(resolved, AUTH_PROFILE_FILENAME);
}

export function resolveLegacyAuthStorePath(agentDir?: string): string {
  const resolved = resolveUserPath(agentDir ?? resolvePlayerOneCodingAgentDir());
  return path.join(resolved, LEGACY_AUTH_FILENAME);
}

export function resolveAuthStorePathForDisplay(agentDir?: string): string {
  const pathname = resolveAuthStorePath(agentDir);
  return pathname.startsWith("~") ? pathname : resolveUserPath(pathname);
}
