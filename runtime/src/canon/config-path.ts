/**
 * Canon fact: where the live config file is.
 *
 * This module is the single owner of the config-location vocabulary (state
 * dirnames, config filenames, their legacy variants) and of the resolution
 * algorithm (state dir -> canonical path -> existing-candidate preference).
 * `config/paths.ts` re-exports everything here and keeps only the
 * process-lifecycle conveniences (import-time constants, runtime port, OAuth
 * dir) that are not this fact.
 *
 * The one copy that cannot import this module is pinned by a source-reading
 * parity test in config-path.test.ts: `ops/deploy/docker-setup.mjs`, a boot
 * script that runs before any TypeScript exists. Its two KNOWN divergences --
 * no legacy candidates, and its own `/data/state` default -- are pinned AS
 * divergences: closing them is a separate ruled fix (defect candidate 3 in
 * planning/single-source-of-truth/config-write-map.md). The plugin's former
 * copy is gone: plugin code resolves through `./paths.ts` via the `player-one-paths`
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
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { PLAYER_ONE_CONFIG_PATH_ENV, PLAYER_ONE_STATE_DIR_ENV, readPlayerOneEnv } from "./env-names.js";

// Support historical (and occasionally misspelled) legacy state dirs.
export const LEGACY_STATE_DIRNAMES = [".clawdbot", ".moldbot"] as const;
export const NEW_STATE_DIRNAME = ".1p";
export const CONFIG_FILENAME = "1p.json";
export const LEGACY_CONFIG_FILENAMES = ["clawdbot.json", "moldbot.json"] as const;

/**
 * The Player One spellings (R1 stage 1; fresh-default flip per the amended 1.1
 * ruling, 2026-09-01; the preference flip per the operator ruling of
 * 2026-09-02, below).
 */
export const PLAYER_ONE_STATE_DIRNAME = ".1p";
export const PLAYER_ONE_CONFIG_FILENAME = "1p.json";

/**
 * WHICH SPELLING WINS (operator ruling, 2026-09-02).
 *
 * **Prefer the Player One name whenever it EXISTS** -- real, or a symlink onto the
 * old name. Fall back to the old name only when the Easy name is absent.
 *
 * The rule this replaces was "any older name present always wins", chosen in
 * R1 stage 1 when the Player One names could only have arrived by accident. That
 * stopped being true when a first-boot migration (since retired) created them
 * deliberately on every bare-metal install, and the operator's complaint was
 * the consequence -- every displayed path still said `.1p` on a platform
 * called Player One. This pair collapses to Player One's names in Phase C5 of the
 * rename (planning/rename-player-one/PLAN.md).
 *
 * Nothing on disk moves and nothing is renamed. Old spellings keep working
 * through the SYMLINK, not through this resolver: a tenant-authored skill, a
 * compiled flow, a Fold container bind or an rclone sync that holds
 * `~/.1p/...` opens the same bytes as before. What changes is only the
 * string this resolver hands back -- which is why every prefix comparison
 * over PERSISTED absolute paths goes through `./path-spellings.ts` instead of
 * a raw `startsWith`.
 *
 * THE ONE SAFETY VALVE. When both spellings exist and neither is a link onto
 * the other, they are two DISTINCT real things and choosing the Player One one
 * could hand the runtime an empty tree or a config it never wrote. That is
 * the marker-less split shape F3 of the 1.1 census, and it is also the
 * hostile shape the old rule existed for: on a tenant the config home is a
 * PVC mount under an otherwise ephemeral HOME, so a stray `mkdir ~/.1p` by
 * a shell user or the customer's own agent must not move the workspaces, the
 * skill trees and the canonical auth store onto the layer that dies at
 * restart. In that shape the old name keeps winning and one loud line names
 * both paths, so the split is found and fixed rather than guessed at.
 *
 * Tenants are untouched either way: `~/.1p` is the chart's mountpoint
 * and the only spelling that exists, and the state dir is env-pinned before
 * any of this is consulted.
 */

const SPLIT_SPELLING_NOTICE_SLOT = Symbol.for("player-one.canon.split-spelling-notices");

function splitSpellingNoticeState(): {
  seen: Set<string>;
  emitter: ((line: string) => void) | null;
} {
  return resolveGlobalSingleton(SPLIT_SPELLING_NOTICE_SLOT, () => ({
    seen: new Set<string>(),
    emitter: null as ((line: string) => void) | null,
  }));
}

/** Test seam for the loud line; the notice is otherwise quiet under vitest. */
export function setSplitSpellingNoticeEmitterForTests(emitter: ((line: string) => void) | null): void {
  const state = splitSpellingNoticeState();
  state.emitter = emitter;
  state.seen.clear();
}

function noteSplitSpelling(oldPath: string, playerOnePath: string): void {
  const state = splitSpellingNoticeState();
  const key = `${oldPath} :: ${playerOnePath}`;
  if (state.seen.has(key)) {
    return;
  }
  state.seen.add(key);
  const line = `[player-one-name-split] ${oldPath} and ${playerOnePath} are two different real entries, not an alias pair; keeping ${oldPath} as the live one. Remove or merge the unexpected ${playerOnePath} to converge on the Player One name.`;
  if (state.emitter) {
    state.emitter(line);
    return;
  }
  // Dependency-free on purpose, like the deprecated-env notice beside it: the
  // canon is in every seam's import graph and must not pull the logging stack
  // in. stderr reaches the journal on every supervised install. Quiet under
  // vitest, where fixtures build this shape deliberately; the pin injects an
  // emitter.
  if (process.env.VITEST) {
    return;
  }
  console.warn(line);
}

/** True when both paths exist and name the same real entry (either is a link onto the other). */
function sameRealEntry(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
}

/**
 * The ruled choice between one old-named path and its Player One twin.
 *
 * Returns the Player One path when it should win, the old path when the split valve
 * trips, and `undefined` when the Player One name is absent so the caller can carry
 * on down its own ladder. Creates nothing and follows nothing but `realpath`.
 */
function preferPlayerOneSpelling(oldPath: string, playerOnePath: string): string | undefined {
  if (!existsQuietly(playerOnePath)) {
    return undefined;
  }
  if (!existsQuietly(oldPath)) {
    return playerOnePath;
  }
  if (sameRealEntry(oldPath, playerOnePath)) {
    return playerOnePath;
  }
  noteSplitSpelling(oldPath, playerOnePath);
  return oldPath;
}

function resolveDefaultHomeDir(): string {
  return resolveRequiredHomeDir(process.env, os.homedir);
}

/** Build a homedir thunk that respects PLAYER_ONE_HOME for the given env. */
function envHomedir(env: NodeJS.ProcessEnv): () => string {
  return () => resolveRequiredHomeDir(env, os.homedir);
}

function legacyStateDirs(homedir: () => string = resolveDefaultHomeDir): string[] {
  return LEGACY_STATE_DIRNAMES.map((dir) => path.join(homedir(), dir));
}

function newStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return path.join(homedir(), NEW_STATE_DIRNAME);
}

function playerOneStateDir(homedir: () => string = resolveDefaultHomeDir): string {
  return path.join(homedir(), PLAYER_ONE_STATE_DIRNAME);
}

function existsQuietly(candidate: string): boolean {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

/**
 * The home-relative config home: `~/.1p` whenever it exists (real, or the
 * migration's link onto `~/.1p`), else an existing `~/.1p`, else
 * `~/.1p`. Creates nothing.
 *
 * The old name wins only where the Easy name is absent, or where the two are
 * distinct real trees and the split valve refuses to guess (see the ruling
 * above). On a k8s tenant the fresh branch is unreachable -- the PVC
 * mountpoint at `~/.1p` exists by definition of being mounted and
 * nothing creates `~/.1p` beside it -- so a tenant keeps resolving the
 * chart-owned old name until the chart says otherwise.
 *
 * `resolveNewStateDir` stays the CANONICAL `~/.1p` on purpose: it is the
 * destination `infra/state-migrations.ts` moves a legacy tree to, and such a
 * tree is an existing install, which keeps its own name.
 */
export function resolvePreferredConfigHome(
  homedir: () => string = resolveDefaultHomeDir,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const newDir = newStateDir(homedir);
  if (env.PLAYER_ONE_TEST_FAST === "1") {
    return newDir;
  }
  const playerOneDir = playerOneStateDir(homedir);
  return preferPlayerOneSpelling(newDir, playerOneDir) ?? (existsQuietly(newDir) ? newDir : playerOneDir);
}

/**
 * The config filename inside `dir`: `1p.json` whenever it is present there
 * (real, or the migration's link onto `1p.json`), else `1p.json`
 * whenever an older name is present, else `1p.json` as the fresh-install
 * default. Creates nothing.
 *
 * The old FAMILY answers as `1p.json` even when the file that actually
 * exists carries a pre-openclaw legacy name: this is the canonical answer, and
 * `resolveConfigPath` below is the one that prefers an existing candidate.
 * The valve is compared against whichever older name is really there, so a
 * live `clawdbot.json` beside a stray `1p.json` still keeps the old family.
 */
export function resolveConfigFilenameIn(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.PLAYER_ONE_TEST_FAST === "1") {
    return CONFIG_FILENAME;
  }
  const olderPath = [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES]
    .map((name) => path.join(dir, name))
    .find(existsQuietly);
  const playerOnePath = path.join(dir, PLAYER_ONE_CONFIG_FILENAME);
  if (!olderPath) {
    return PLAYER_ONE_CONFIG_FILENAME;
  }
  return preferPlayerOneSpelling(olderPath, playerOnePath) === playerOnePath ? PLAYER_ONE_CONFIG_FILENAME : CONFIG_FILENAME;
}

/**
 * Config filenames in preference order for ONE directory. The preferred
 * spelling leads; membership never changes, so every caller that enumerates
 * candidates (the protected-path specs among them) still covers both.
 */
function configFilenamesIn(dir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return resolveConfigFilenameIn(dir, env) === PLAYER_ONE_CONFIG_FILENAME
    ? [PLAYER_ONE_CONFIG_FILENAME, CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES]
    : [CONFIG_FILENAME, ...LEGACY_CONFIG_FILENAMES, PLAYER_ONE_CONFIG_FILENAME];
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
 * Can be overridden via PLAYER_ONE_STATE_DIR (either spelling of the canon pair).
 * Default: an existing ~/.easy, else an existing ~/.openclaw, else an existing
 * legacy dir, else ~/.1p (the fresh-install default).
 *
 * The valve is applied against whichever OLD name is really there, so a legacy
 * `~/.clawdbot` beside a distinct real `~/.1p` still keeps the old tree --
 * a legacy install is somebody's install, and it is not displaced by a stray
 * directory.
 */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env, homedir: () => string = envHomedir(env)): string {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const override = readPlayerOneEnv(env, PLAYER_ONE_STATE_DIR_ENV);
  if (override) {
    return resolveUserPath(override, env, effectiveHomedir);
  }
  const newDir = newStateDir(effectiveHomedir);
  if (env.PLAYER_ONE_TEST_FAST === "1") {
    return newDir;
  }
  const playerOneDir = playerOneStateDir(effectiveHomedir);
  const olderDir = [newDir, ...legacyStateDirs(effectiveHomedir)].find(existsQuietly);
  if (!olderDir) {
    return playerOneDir;
  }
  return preferPlayerOneSpelling(olderDir, playerOneDir) ?? olderDir;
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
 * Can be overridden via PLAYER_ONE_CONFIG_PATH (either spelling of the canon pair).
 * Default: `<stateDir>/1p.json` when an older name is present in the
 * state dir, else `<stateDir>/1p.json` (the fresh-install default).
 */
export function resolveCanonicalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  const override = readPlayerOneEnv(env, PLAYER_ONE_CONFIG_PATH_ENV);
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
  if (env.PLAYER_ONE_TEST_FAST === "1") {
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
  const override = readPlayerOneEnv(env, PLAYER_ONE_CONFIG_PATH_ENV);
  if (override) {
    return resolveUserPath(override, env, homedir);
  }
  if (env.PLAYER_ONE_TEST_FAST === "1") {
    return path.join(stateDir, CONFIG_FILENAME);
  }
  const stateOverride = readPlayerOneEnv(env, PLAYER_ONE_STATE_DIR_ENV);
  const candidates = configFilenamesIn(stateDir, env).map((name) => path.join(stateDir, name));
  const existing = candidates.find(existsQuietly);
  if (existing) {
    return existing;
  }
  // No candidate exists, so a first write creates the Player One name (the
  // fresh-install default since the amended 1.1 ruling).
  const fallback = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);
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
  const explicit = readPlayerOneEnv(env, PLAYER_ONE_CONFIG_PATH_ENV);
  const candidates: string[] = [];
  if (explicit) {
    candidates.push(resolveUserPath(explicit, env, effectiveHomedir));
    if (!options.includeFallbacksWhenExplicit) {
      return candidates;
    }
  }

  const stateDirOverride = readPlayerOneEnv(env, PLAYER_ONE_STATE_DIR_ENV);
  if (stateDirOverride) {
    const resolved = resolveUserPath(stateDirOverride, env, effectiveHomedir);
    candidates.push(...configFilenamesIn(resolved, env).map((name) => path.join(resolved, name)));
  }

  // The PREFERRED config home leads, so the first existing candidate carries
  // the spelling the resolver answers. Membership is unchanged -- every dir
  // and every filename still appears -- which is what keeps the protected-path
  // specs covering both spellings (infra/agent-protected-path.ts).
  const defaultDirs = dedupe([
    resolvePreferredConfigHome(effectiveHomedir, env),
    newStateDir(effectiveHomedir),
    ...legacyStateDirs(effectiveHomedir),
    playerOneStateDir(effectiveHomedir),
  ]);
  for (const dir of defaultDirs) {
    candidates.push(...configFilenamesIn(dir, env).map((name) => path.join(dir, name)));
  }
  return candidates;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
