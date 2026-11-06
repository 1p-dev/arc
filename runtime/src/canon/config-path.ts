/**
 * Canon fact: where the live config file is.
 *
 * This module is the single owner of the config-location vocabulary (the
 * state dirname and the config filename) and of the resolution algorithm
 * (state dir -> canonical path -> existing-candidate preference).
 * `config/paths.ts` re-exports everything here and keeps only the
 * process-lifecycle conveniences (import-time constants, runtime port, OAuth
 * dir) that are not this fact.
 *
 * The one copy that cannot import this module is pinned by a source-reading
 * parity test in config-path.test.ts: `ops/deploy/docker-setup.mjs`, a boot
 * script that runs before any TypeScript exists. It reaches the config
 * filename through the `player-one/plugin-sdk/state-paths` seam, and its own
 * `/data/state` default is pinned AS a divergence. The plugin's former copy is
 * gone: plugin code resolves through `./paths.ts` via the `player-one-paths`
 * seam.
 *
 * Background: private-repo/1p/plans/single-source-of-truth/details/config-write-map.md (fact
 * "live config path resolution"), sections/config-write-authority.md D1/D2,
 * and canon.md ruling 16.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHomeRelativePath, resolveRequiredHomeDir } from "../infra/home-dir.js";

/** `~/.1p`: the config home, and the state dir when no override is set. */
export const PLAYER_ONE_STATE_DIRNAME = ".1p";
/** The live config file's name inside the state dir. */
export const PLAYER_ONE_CONFIG_FILENAME = "1p.json";

function resolveDefaultHomeDir(): string {
  return resolveRequiredHomeDir(process.env, os.homedir);
}

/** Build a homedir thunk that respects PLAYER_ONE_HOME for the given env. */
function envHomedir(env: NodeJS.ProcessEnv): () => string {
  return () => resolveRequiredHomeDir(env, os.homedir);
}

function existsQuietly(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** The home-relative config home, `~/.1p`. Creates nothing. */
export function resolveConfigHome(homedir: () => string = resolveDefaultHomeDir): string {
  return path.join(homedir(), PLAYER_ONE_STATE_DIRNAME);
}

/**
 * State directory for mutable data (sessions, logs, caches).
 * `PLAYER_ONE_STATE_DIR` (trimmed, `~`-expanded, resolved), else `~/.1p`.
 */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env, homedir: () => string = envHomedir(env)): string {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const override = trimToUndefined(env.PLAYER_ONE_STATE_DIR);
  if (override) {
    return resolveUserPath(override, env, effectiveHomedir);
  }
  return resolveConfigHome(effectiveHomedir);
}

function resolveUserPath(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string {
  return resolveHomeRelativePath(input, { env, homedir });
}

/**
 * Config file path (JSON or JSON5).
 * `PLAYER_ONE_CONFIG_PATH` (trimmed, `~`-expanded, resolved), else
 * `<stateDir>/1p.json`.
 */
export function resolveCanonicalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  const override = trimToUndefined(env.PLAYER_ONE_CONFIG_PATH);
  if (override) {
    return resolveUserPath(override, env, envHomedir(env));
  }
  return path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);
}

/**
 * Resolve the active config path by preferring existing config candidates
 * before falling back to the canonical path.
 */
export function resolveConfigPathCandidate(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string {
  if (env.PLAYER_ONE_TEST_FAST === "1") {
    return resolveCanonicalConfigPath(env, resolveStateDir(env, homedir));
  }
  const existing = resolveDefaultConfigCandidates(env, homedir).find(existsQuietly);
  if (existing) {
    return existing;
  }
  return resolveCanonicalConfigPath(env, resolveStateDir(env, homedir));
}

/**
 * Active config path (prefers existing config files).
 */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
  homedir: () => string = envHomedir(env),
): string {
  const override = trimToUndefined(env.PLAYER_ONE_CONFIG_PATH);
  if (override) {
    return resolveUserPath(override, env, homedir);
  }
  const inStateDir = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);
  if (env.PLAYER_ONE_TEST_FAST === "1" || existsQuietly(inStateDir)) {
    return inStateDir;
  }
  if (trimToUndefined(env.PLAYER_ONE_STATE_DIR)) {
    return inStateDir;
  }
  if (path.resolve(stateDir) === path.resolve(resolveStateDir(env, homedir))) {
    return resolveConfigPathCandidate(env, homedir);
  }
  return inStateDir;
}

/**
 * Resolve default config path candidates across default locations.
 * Order: explicit config path -> the state dir override's config -> the
 * config home's config.
 */
export function resolveDefaultConfigCandidates(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
  options: { includeFallbacksWhenExplicit?: boolean } = {},
): string[] {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const explicit = trimToUndefined(env.PLAYER_ONE_CONFIG_PATH);
  const candidates: string[] = [];
  if (explicit) {
    candidates.push(resolveUserPath(explicit, env, effectiveHomedir));
    if (!options.includeFallbacksWhenExplicit) {
      return candidates;
    }
  }

  const stateDirOverride = trimToUndefined(env.PLAYER_ONE_STATE_DIR);
  if (stateDirOverride) {
    candidates.push(path.join(resolveUserPath(stateDirOverride, env, effectiveHomedir), PLAYER_ONE_CONFIG_FILENAME));
  }
  candidates.push(path.join(resolveConfigHome(effectiveHomedir), PLAYER_ONE_CONFIG_FILENAME));
  return [...new Set(candidates)];
}
