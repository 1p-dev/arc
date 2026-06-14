import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveJsonFileAtomic } from "../../infra/json-file.js";
import { resolveUserPath } from "../../utils.js";
import { resolveOpenClawAgentDir } from "../agent-paths.js";
import { AUTH_PROFILE_FILENAME, AUTH_STORE_VERSION, LEGACY_AUTH_FILENAME, log } from "./constants.js";
import type { AuthProfileStore } from "./types.js";

/**
 * The auth store's CANONICAL path: HOME-relative
 * (`$HOME/.openclaw/agents/default/agent/auth-profiles.json`), independent of
 * `OPENCLAW_STATE_DIR`. This mirrors the plugin's `getCanonicalAuthDir()` -- the
 * file the plugin writes to and that every agent's per-agent `auth-profiles.json`
 * symlinks to. Reading and writing this one file directly (no symlink, no
 * per-agent copy) is the single-store end state.
 */
export function resolveCanonicalAuthStorePath(): string {
  return path.join(os.homedir(), ".openclaw", "agents", "default", "agent", AUTH_PROFILE_FILENAME);
}

// One-time, per-process decision: should EVERY agent's auth read/write resolve
// the single canonical store? Gated OFF by default behind
// `OPENCLAW_AUTH_SINGLE_STORE`. The first step of retiring the per-agent symlink
// centralisation -- and the dangerous one, because the gateway reads
// state-dir-relative while the canonical is HOME-relative, so on k8s the symlink
// is the ONLY bridge. We therefore centralise ONLY when the flag is on AND the
// current default state-dir auth path resolves (via the existing symlink) to the
// SAME real file as the canonical -- proof the bridge is intact. If a DIVERGENT
// real file sits at the state-dir path, we do NOT centralise (it would orphan
// that file's credentials): fall back to per-agent resolution and log. This makes
// the flag safe to enable on a k8s tenant for verification before any symlink is
// ever removed.
let singleStoreDecision: boolean | null = null;

function authSingleStoreEnabled(): boolean {
  if (singleStoreDecision !== null) {
    return singleStoreDecision;
  }
  const raw = process.env.OPENCLAW_AUTH_SINGLE_STORE?.trim().toLowerCase();
  if (raw !== "1" && raw !== "true" && raw !== "on") {
    singleStoreDecision = false;
    return false;
  }
  try {
    const canonical = resolveCanonicalAuthStorePath();
    const stateDefault = path.join(
      resolveUserPath(resolveOpenClawAgentDir()),
      AUTH_PROFILE_FILENAME,
    );
    if (path.resolve(stateDefault) === path.resolve(canonical)) {
      // Bare metal (state dir == HOME): the two paths are literally the same.
      singleStoreDecision = true;
    } else if (!fs.existsSync(stateDefault) || !fs.existsSync(canonical)) {
      // No state-dir copy yet (e.g. fresh tenant): the canonical is authoritative.
      singleStoreDecision = true;
    } else if (fs.realpathSync(stateDefault) === fs.realpathSync(canonical)) {
      // The state-dir path is a symlink onto the canonical: the bridge is intact.
      singleStoreDecision = true;
    } else {
      singleStoreDecision = false;
      log.warn(
        "OPENCLAW_AUTH_SINGLE_STORE set but the state-dir auth path diverges from the canonical; staying on per-agent resolution",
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
    log.info(
      "auth single-store ENABLED: every agent resolves the one canonical auth store",
      { canonical: resolveCanonicalAuthStorePath() },
    );
  }
  return singleStoreDecision;
}

export function resolveAuthStorePath(agentDir?: string): string {
  if (authSingleStoreEnabled()) {
    return resolveCanonicalAuthStorePath();
  }
  const resolved = resolveUserPath(agentDir ?? resolveOpenClawAgentDir());
  return path.join(resolved, AUTH_PROFILE_FILENAME);
}

export function resolveLegacyAuthStorePath(agentDir?: string): string {
  const resolved = resolveUserPath(agentDir ?? resolveOpenClawAgentDir());
  return path.join(resolved, LEGACY_AUTH_FILENAME);
}

export function resolveAuthStorePathForDisplay(agentDir?: string): string {
  const pathname = resolveAuthStorePath(agentDir);
  return pathname.startsWith("~") ? pathname : resolveUserPath(pathname);
}

export function ensureAuthStoreFile(pathname: string) {
  if (fs.existsSync(pathname)) {
    return;
  }
  const payload: AuthProfileStore = {
    version: AUTH_STORE_VERSION,
    profiles: {},
  };
  saveJsonFileAtomic(pathname, payload);
}
