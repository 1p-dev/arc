import os from "node:os";
import path from "node:path";
import { resolveConfigPathCandidate, resolveStateDir } from "../canon/config-path.js";
import { resolveHomeRelativePath, resolveRequiredHomeDir } from "../infra/home-dir.js";
import type { PlayerOneConfig } from "./types.js";

/**
 * The config-location fact (state dirnames, config filenames, resolution
 * algorithm) is owned by ../canon/config-path.ts -- see canon.md ruling 16.
 * This module re-exports it unchanged and keeps only what is not that fact:
 * import-time constants, Nix mode, the runtime lock dir, OAuth paths, and the
 * runtime port.
 */
export {
  resolveCanonicalConfigPath,
  resolveConfigPath,
  resolveConfigPathCandidate,
  resolveDefaultConfigCandidates,
  resolveLegacyStateDir,
  resolveLegacyStateDirs,
  resolveNewStateDir,
  resolveStateDir,
} from "../canon/config-path.js";

/**
 * Nix mode detection: When PLAYER_ONE_NIX_MODE=1, the runtime is running under Nix.
 * In this mode:
 * - No auto-install flows should be attempted
 * - Missing dependencies should produce actionable Nix-specific error messages
 * - Config is managed externally (read-only from Nix perspective)
 */
export function resolveIsNixMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PLAYER_ONE_NIX_MODE === "1";
}

export const isNixMode = resolveIsNixMode();

/** Build a homedir thunk that respects PLAYER_ONE_HOME for the given env. */
function envHomedir(env: NodeJS.ProcessEnv): () => string {
  return () => resolveRequiredHomeDir(env, os.homedir);
}

export const STATE_DIR = resolveStateDir();

export const CONFIG_PATH = resolveConfigPathCandidate();

export const DEFAULT_GATEWAY_PORT = 18789;

/**
 * Runtime lock directory (ephemeral).
 * Default: os.tmpdir()/player-one-<uid> (uid suffix when available).
 */
export function resolveGatewayLockDir(tmpdir: () => string = os.tmpdir): string {
  const base = tmpdir();
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const suffix = uid != null ? `player-one-${uid}` : "openclaw";
  return path.join(base, suffix);
}

const OAUTH_FILENAME = "oauth.json";

/**
 * OAuth credentials storage directory.
 *
 * Precedence:
 * - `PLAYER_ONE_OAUTH_DIR` (explicit override)
 * - `$*_STATE_DIR/credentials` (canonical server/default)
 */
export function resolveOAuthDir(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  const override = env.PLAYER_ONE_OAUTH_DIR?.trim();
  if (override) {
    return resolveHomeRelativePath(override, { env, homedir: envHomedir(env) });
  }
  return path.join(stateDir, "credentials");
}

export function resolveOAuthPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  return path.join(resolveOAuthDir(env, stateDir), OAUTH_FILENAME);
}

export function resolveGatewayPort(cfg?: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): number {
  const envRaw = env.PLAYER_ONE_GATEWAY_PORT?.trim();
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const configPort = cfg?.gateway?.port;
  if (typeof configPort === "number" && Number.isFinite(configPort)) {
    if (configPort > 0) {
      return configPort;
    }
  }
  return DEFAULT_GATEWAY_PORT;
}
