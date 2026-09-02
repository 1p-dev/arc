/**
 * Canon fact: where the live config file is.
 *
 * This module is the single owner of the config-location vocabulary (state
 * dirnames, config filenames, their legacy variants) and of the resolution
 * algorithm (state dir -> canonical path -> existing-candidate preference).
 * `config/paths.ts` re-exports everything here and keeps only the
 * process-lifecycle conveniences (import-time constants, gateway port, OAuth
 * dir) that are not this fact.
 *
 * The one copy that cannot import this module is pinned by a source-reading
 * parity test in config-path.test.ts: `plugin/scripts/docker-setup.mjs`, a boot
 * script that runs before any TypeScript exists. Its two KNOWN divergences --
 * no legacy candidates, and its own `/data/state` default -- are pinned AS
 * divergences: closing them is a separate ruled fix (defect candidate 3 in
 * planning/single-source-of-truth/config-write-map.md). The plugin's former
 * copy is gone: plugin code resolves through `./paths.ts` via the `easy-paths`
 * seam, and the env-override drift it carried (#647) was closed first.
 *
 * Background: planning/single-source-of-truth/config-write-map.md (fact
 * "live config path resolution"), sections/config-write-authority.md D1/D2,
 * and canon.md ruling 16 (scope extension, landed by the domain lane).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHomeRelativePath, resolveRequiredHomeDir } from "../infra/home-dir.js";
import { EASY_CONFIG_PATH_ENV, EASY_STATE_DIR_ENV, readEasyEnv } from "./env-names.js";

// Support historical (and occasionally misspelled) legacy state dirs.
export const LEGACY_STATE_DIRNAMES = [".clawdbot", ".moldbot"] as const;
export const NEW_STATE_DIRNAME = ".openclaw";
export const CONFIG_FILENAME = "openclaw.json";
export const LEGACY_CONFIG_FILENAMES = ["clawdbot.json", "moldbot.json"] as const;

/**
 * The Easy spellings (R1 stage 1; fresh-default flip per the amended 1.1
 * ruling, 2026-09-01).
 *
 * The order stays old-name-first on purpose, and it is a safety rule, not a
 * taste: on a tenant the config home is a PVC mount under a HOME whose other
 * entries are ephemeral, so an old name present ALWAYS wins -- a stray
 * `mkdir ~/.easy` by a shell user or the customer's own agent must not move
 * the workspaces, the skill trees and the canonical auth store onto the layer
 * that disappears at restart, and an empty `easy.json` dropped beside the
 * real config must not become the live config.
 *
 * What the amended ruling changed is the two ends of the ladder, not its
 * order: a FRESH install (nothing at any name) is born on the Easy names,
 * and an EXISTING install is NEVER moved -- external systems hold absolute
 * paths into its tree (Fold binds, rclone sync, inotify watchers, tenant
 * skills), so the first-boot migration (`migrations/easy-name-aliases.ts`)
 * only adds `~/.easy` and `easy.json` as symlinks BESIDE the real old-named
 * entries, which this resolver answers exactly as before. On k8s the fresh
 * branch is unreachable (the PVC mountpoint exists by definition) and the
 * migration refuses by hard guard: tenants converge through chart and env
 * updates, on infra's schedule.
 */
export const EASY_STATE_DIRNAME = ".easy";
export const EASY_CONFIG_FILENAME = "easy.json";

function resolveDefaultHomeDir(): string {
  return resolveRequiredHomeDir(process.env, os.homedir);
}

/** Build a homedir thunk that respects EASY_HOME for the given env. */
function envHomedir(env: NodeJS.ProcessEnv): () => string {
  return () => resolveRequiredHomeDir(env, os.homedir);
}

function legacyStateDirs(homedir: () => string = resolveDefaultHomeDir): string[] {
  return LEGACY_STATE_DIRNAMES.map((dir) => path.join(homedir(), dir));
}

function newStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return path.join(homedir(), NEW_STATE_DIRNAME);
}

function easyStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return path.join(homedir(), EASY_STATE_DIRNAME);
}

function existsQuietly(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

/**
 * The home-relative config home: `~/.openclaw` whenever it exists, else
 * `~/.easy`. Creates nothing.
 *
 * An EXISTING old-named install always wins (and, per the amended 1.1 ruling,
 * is never moved -- the first-boot migration only adds `~/.easy` as a symlink
 * beside it, which this resolver never needs to inspect: the real directory
 * it answers is the same tree the link reaches). The neither-exists fallback
 * is `~/.easy` since the same ruling: a FRESH install is born on the Easy
 * name and never learns the old one. On a k8s tenant the fresh branch is
 * unreachable -- the PVC mountpoint at `~/.openclaw` exists by definition of
 * being mounted, so a tenant keeps resolving the chart-owned old name.
 *
 * `resolveNewStateDir` stays the CANONICAL `~/.openclaw` on purpose: it is the
 * destination `infra/state-migrations.ts` moves a legacy tree to, and such a
 * tree is an existing install, which keeps its old name.
 */
export function resolvePreferredConfigHome(
  homedir: () => string = resolveDefaultHomeDir,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const newDir = newStateDir(homedir);
  if (env.OPENCLAW_TEST_FAST === "1") {
    return newDir;
  }
  if (existsQuietly(newDir)) {
    return newDir;
  }
  return easyStateDir(homedir);
}

/**
 * The config filename inside `dir`: `openclaw.json` whenever an older name is
 * present there, else `easy.json`. Creates nothing. An existing old-named
 * config always wins (and is never renamed -- the migration only links
 * `easy.json` at it); the none-present fallback is `easy.json` since the
 * amended 1.1 ruling, so a FIRST write creates the Easy name and a fresh
 * install never learns the old one.
 */
export function resolveConfigFilenameIn(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.OPENCLAW_TEST_FAST === "1") {
    return CONFIG_FILENAME;
  }
  const olderPresent = [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES].some((name) =>
    existsQuietly(path.join(dir, name)),
  );
  if (olderPresent) {
    return CONFIG_FILENAME;
  }
  return EASY_CONFIG_FILENAME;
}

/** Config filenames in preference order for one directory: current, legacy, Easy. */
function configFilenames(): string[] {
  return [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES, EASY_CONFIG_FILENAME];
}

export function resolveLegacyStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return legacyStateDirs(homedir)[0] ?? newStateDir(homedir);
}

export function resolveLegacyStateDirs(homedir: () => string = resolveDefaultHomeDir): string[] {
  return legacyStateDirs(homedir);
}

export function resolveNewStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return newStateDir(homedir);
}

/**
 * State directory for mutable data (sessions, logs, caches).
 * Can be overridden via EASY_STATE_DIR (either spelling of the canon pair).
 * Default: an existing ~/.openclaw, else an existing legacy dir, else an
 * existing ~/.easy, else ~/.easy (the fresh-install default since the amended
 * 1.1 ruling: an existing old-named tree always wins and is never moved; a
 * fresh install is born on the Easy name).
 */
export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const override = readEasyEnv(env, EASY_STATE_DIR_ENV);
  if (override) {
    return resolveUserPath(override, env, effectiveHomedir);
  }
  const newDir = newStateDir(effectiveHomedir);
  if (env.OPENCLAW_TEST_FAST === "1") {
    return newDir;
  }
  const easyDir = easyStateDir(effectiveHomedir);
  const candidates = [newDir, ...legacyStateDirs(effectiveHomedir), easyDir];
  return candidates.find(existsQuietly) ?? easyDir;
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
 * Can be overridden via EASY_CONFIG_PATH (either spelling of the canon pair).
 * Default: `<stateDir>/openclaw.json` when an older name is present in the
 * state dir, else `<stateDir>/easy.json` (the fresh-install default).
 */
export function resolveCanonicalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  const override = readEasyEnv(env, EASY_CONFIG_PATH_ENV);
  if (override) {
    return resolveUserPath(override, env, envHomedir(env));
  }
  return path.join(stateDir, resolveConfigFilenameIn(stateDir, env));
}

/**
 * Resolve the active config path by preferring existing config candidates
 * before falling back to the canonical path.
 */
export function resolveConfigPathCandidate(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string {
  if (env.OPENCLAW_TEST_FAST === "1") {
    return resolveCanonicalConfigPath(env, resolveStateDir(env, homedir));
  }
  const candidates = resolveDefaultConfigCandidates(env, homedir);
  const existing = candidates.find(existsQuietly);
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
  const override = readEasyEnv(env, EASY_CONFIG_PATH_ENV);
  if (override) {
    return resolveUserPath(override, env, homedir);
  }
  if (env.OPENCLAW_TEST_FAST === "1") {
    return path.join(stateDir, CONFIG_FILENAME);
  }
  const stateOverride = readEasyEnv(env, EASY_STATE_DIR_ENV);
  const candidates = configFilenames().map((name) => path.join(stateDir, name));
  const existing = candidates.find(existsQuietly);
  if (existing) {
    return existing;
  }
  // No candidate exists, so a first write creates the Easy name (the
  // fresh-install default since the amended 1.1 ruling).
  const fallback = path.join(stateDir, EASY_CONFIG_FILENAME);
  if (stateOverride) {
    return fallback;
  }
  const defaultStateDir = resolveStateDir(env, homedir);
  if (path.resolve(stateDir) === path.resolve(defaultStateDir)) {
    return resolveConfigPathCandidate(env, homedir);
  }
  return fallback;
}

/**
 * Resolve default config path candidates across default locations.
 * Order: explicit config path → state-dir-derived paths → new default.
 */
export function resolveDefaultConfigCandidates(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
  options: { includeFallbacksWhenExplicit?: boolean } = {},
): string[] {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const explicit = readEasyEnv(env, EASY_CONFIG_PATH_ENV);
  const candidates: string[] = [];
  if (explicit) {
    candidates.push(resolveUserPath(explicit, env, effectiveHomedir));
    if (!options.includeFallbacksWhenExplicit) {
      return candidates;
    }
  }

  const stateDirOverride = readEasyEnv(env, EASY_STATE_DIR_ENV);
  if (stateDirOverride) {
    const resolved = resolveUserPath(stateDirOverride, env, effectiveHomedir);
    candidates.push(...configFilenames().map((name) => path.join(resolved, name)));
  }

  const defaultDirs = [
    newStateDir(effectiveHomedir),
    ...legacyStateDirs(effectiveHomedir),
    easyStateDir(effectiveHomedir),
  ];
  for (const dir of defaultDirs) {
    candidates.push(...configFilenames().map((name) => path.join(dir, name)));
  }
  return candidates;
}
