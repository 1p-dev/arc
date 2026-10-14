/**
 * Canon fact: where the platform's trees are.
 *
 * Player One keeps two roots on purpose, and they coincide only on bare metal:
 *
 *   the STATE DIR   -- `EASY_STATE_DIR` (or its legacy OpenClaw spelling), else the
 *                      config home. Mutable runtime state: the live config
 *                      file, per-agent registration and session stores, the
 *                      databases. `/data/state` on a k8s tenant, the config
 *                      home on mai.
 *   the CONFIG HOME -- an existing `~/.1p` first, real or the migration's
 *                      symlink onto `~/.1p`; else an existing
 *                      `~/.openclaw`; else `~/.easy`. Two DISTINCT real trees
 *                      keep the old one and say so loudly (the split valve in
 *                      `./config-path.ts`). Under the effective home
 *                      (`EASY_HOME`, or its legacy OpenClaw spelling, else HOME). The
 *                      intentionally HOME-managed trees: workspaces, synced
 *                      and custom skills, skill-data, agent templates,
 *                      extensions, the canonical auth store.
 *
 * Both names work everywhere and mean the same thing (R1 stage 1): the Player One
 * spelling is preferred, the old one accepted, and nothing here creates a tree
 * or a file under the new name -- `./env-names.ts` owns the pairs, and
 * `./config-path.ts` owns the two "preferred when present" rules.
 *
 * A path check that passes on mai therefore proves nothing about k8s. Every
 * consumer, runtime or plugin, picks the root its artefact actually lives in
 * through the resolvers here; nothing else derives `~/.1p` or
 * `<stateDir>/...` on its own. The 2026-06-14 incident (the plugin resolved
 * `os.homedir()` where the runtime read `PLAYER_ONE_STATE_DIR`, and put its
 * database in a different tree on k8s) and the 2026-08-17 one (two writes to a
 * same-named config under the config home that the runtime never reads) are
 * both this fact restated by hand.
 *
 * The state dir and the config file path themselves are owned by
 * `./config-path.ts` (the config-location fact, canon.md ruling 16); this
 * module imports them and owns everything that hangs off the two roots. The
 * container preflight (`ops/deploy/docker-setup.mjs`) cannot import
 * TypeScript and is source-pinned in `config-path.test.ts`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { normalizeWindowsPathForComparison } from "../infra/path-guards.js";
import {
  PLAYER_ONE_STATE_DIRNAME,
  LEGACY_STATE_DIRNAMES,
  NEW_STATE_DIRNAME,
  resolveCanonicalConfigPath,
  resolvePreferredConfigHome,
  resolveStateDir,
} from "./config-path.js";

type Env = NodeJS.ProcessEnv;

/** `<stateDir>/agents` -- per-agent registration, sessions, transcripts. */
export const AGENTS_DIRNAME = "agents";
/** `<configHome>/workspaces` -- the conventional workspace root. */
export const WORKSPACES_DIRNAME = "workspaces";
/** `<configHome>/custom-skills` -- skills this instance's agents create. */
export const CUSTOM_SKILLS_DIRNAME = "custom-skills";
/** `<configHome>/skills` -- the managed tree skills-sync writes every boot. */
export const MANAGED_SKILLS_DIRNAME = "skills";
/** `<workspace>/.1p/workspace-state.json` -- the setup-complete marker. */
export const WORKSPACE_STATE_DIRNAME = ".1p";
export const WORKSPACE_STATE_FILENAME = "workspace-state.json";

/**
 * The state dir: `PLAYER_ONE_STATE_DIR` (trimmed, `~`-expanded, resolved), else
 * an existing `~/.easy`, else an existing `~/.openclaw`, else an existing
 * legacy dir, else `~/.1p`.
 * Delegates to the config-location fact; kept here as the one Player One-named entry.
 */
export function resolvePlayerOneStateDir(env: Env = process.env): string {
  return resolveStateDir(env);
}

/** A path under the state dir. */
export function playerOneStatePath(...segments: string[]): string {
  return path.join(resolvePlayerOneStateDir(), ...segments);
}

/**
 * The live config file: `PLAYER_ONE_CONFIG_PATH` (trimmed, `~`-expanded,
 * resolved), else `<stateDir>/1p.json` where the Player One name is present and
 * `<stateDir>/1p.json` where only an older one is. This is the canonical answer;
 * the runtime's existing-candidate preference (`resolveConfigPathCandidate`,
 * which also honours legacy filenames and dirs) gives the same answer on every
 * Player One layout, which `paths.test.ts` pins.
 */
export function resolvePlayerOneConfigPath(env: Env = process.env): string {
  return resolveCanonicalConfigPath(env);
}

/**
 * The config home under the effective home (`EASY_HOME`, else its legacy OpenClaw spelling,
 * else HOME, else the OS home): an existing `~/.1p` first, else an
 * existing `~/.openclaw`, else `~/.easy` (`config-path.ts`'s
 * resolvePreferredConfigHome). NOT the state dir: on a k8s tenant the two
 * diverge, and mixing them up stays invisible until it reaches one.
 */
export function resolvePlayerOneConfigHome(env: Env = process.env, homedir: () => string = os.homedir): string {
  return resolvePreferredConfigHome(() => resolveRequiredHomeDir(env, homedir), env);
}

/**
 * The config home under a home directory the caller has ALREADY resolved.
 *
 * For the callers that are handed an explicit home and must not let the
 * environment override it -- `config/credential-paths.ts` resolves the legacy
 * credentials root from a home a scoped run supplies, and passing that through
 * `resolvePlayerOneConfigHome` would let HOME win over it (#553).
 */
export function playerOneConfigHomeUnder(home: string, env: Env = process.env): string {
  return resolvePreferredConfigHome(() => home, env);
}

/** A path under the config home. */
export function playerOneConfigHomePath(...segments: string[]): string {
  return path.join(resolvePlayerOneConfigHome(), ...segments);
}

/**
 * Every place a config-home file may already be: under the config home first,
 * then under each spelling of it (`~/.openclaw`, `~/.easy`). For a guard that
 * must cover the file wherever it is, and for `resolveConfigHomeFile`.
 */
export function configHomeFileCandidates(
  name: string,
  env: Env = process.env,
  homedir: () => string = os.homedir,
): string[] {
  const home = resolveRequiredHomeDir(env, homedir);
  const preferred = path.join(
    resolvePreferredConfigHome(() => home, env),
    name,
  );
  const spellings = [NEW_STATE_DIRNAME, PLAYER_ONE_STATE_DIRNAME].map((dir) => path.join(home, dir, name));
  return [preferred, ...spellings.filter((candidate) => candidate !== preferred)];
}

/**
 * A file that belongs under the config home: there, unless the file already
 * exists under the other spelling, which then stays in use so what it holds is
 * never orphaned by a fresh copy beside it. Creates nothing. For files that
 * were once written to a literal `~/.1p` path (the exec approvals file
 * and its socket), which on a fresh `~/.1p` install created the old tree.
 */
export function resolveConfigHomeFile(
  name: string,
  env: Env = process.env,
  homedir: () => string = os.homedir,
): string {
  const [preferred, ...others] = configHomeFileCandidates(name, env, homedir);
  if (existsQuietly(preferred)) {
    return preferred;
  }
  return others.find(existsQuietly) ?? preferred;
}

function existsQuietly(candidate: string): boolean {
  try {
    // lstat, so a socket or a dangling link still counts as there.
    fs.lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

/** `<stateDir>/agents`. */
export function resolvePlayerOneAgentsDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneStateDir(env), AGENTS_DIRNAME);
}

/** `<stateDir>/agents/<agentId>`: the agent's registration file, sessions and transcripts. */
export function resolvePlayerOneAgentDir(agentId: string, env: Env = process.env): string {
  return path.join(resolvePlayerOneAgentsDir(env), agentId);
}

/**
 * The conventional workspaces root, `<configHome>/workspaces`. Agent creation
 * registers `<root>/<id>` explicitly; an existing agent may have registered a
 * custom or shared path, so resolve an EXISTING agent's workspace from its
 * registration (`agents/workspace.ts`), never by deriving it from the id.
 */
export function resolvePlayerOneWorkspacesDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneConfigHome(env), WORKSPACES_DIRNAME);
}

/** The explicit conventional workspace path used when creating an agent. */
export function playerOneWorkspaceDir(agentId: string, env: Env = process.env): string {
  return path.join(resolvePlayerOneWorkspacesDir(env), agentId);
}

/** `<workspace>/.1p/workspace-state.json`, wherever the workspace is. */
export function playerOneWorkspaceStatePath(workspaceDir: string): string {
  return path.join(workspaceDir, WORKSPACE_STATE_DIRNAME, WORKSPACE_STATE_FILENAME);
}

/**
 * The SINGLE-STORE canonical auth dir, `<configHome>/agents/default/agent`,
 * HOME-relative regardless of the state dir. It is the live store only while
 * single-store is enabled (`agents/auth-profiles/paths.ts` decides); a caller
 * asking where the live credential is gates on that, never on this path alone.
 */
export function resolvePlayerOneCanonicalAuthDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneConfigHome(env), AGENTS_DIRNAME, "default", "agent");
}

/**
 * `<configHome>/custom-skills`: the skills this instance's agents create and
 * share. Separate from the bundled `<configHome>/skills`, which skills-sync
 * overwrites every boot, so a redeploy never clears it.
 */
export function resolvePlayerOneCustomSkillsDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneConfigHome(env), CUSTOM_SKILLS_DIRNAME);
}

/**
 * `<configHome>/skills`: the MANAGED skills tree, and the one answer to "where
 * are this instance's skills".
 *
 * Resolved the way its WRITER resolves it. `agents/skills/sync.ts` writes every
 * shipped skill here through `resolvePlayerOneConfigHome`, so a reader that derives
 * the root from the STATE dir reads a different directory on any tenant that
 * sets `PLAYER_ONE_STATE_DIR` -- which every container deploy does. That is #751: the
 * catalogue resolved the config home and worked, while the old workspace loader,
 * the `skills.status` listing and the change watcher each joined `"skills"` onto
 * the runtime's `CONFIG_DIR` (`PLAYER_ONE_STATE_DIR` when set) and read `/data/state/
 * skills`, a root holding nothing. `skills.status` answered `skills: []`, both
 * admin pages rendered empty, and the watcher covered no shipped skill. Bare
 * metal leaves the variable unset, where the two roots coincide, so nobody saw
 * it for as long as the split existed.
 *
 * Call it; never hold it. `utils.ts`'s `CONFIG_DIR` is computed once at import
 * and froze the answer for the process, which is also why a test could not move
 * the root under the reader.
 */
export function resolvePlayerOneManagedSkillsDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneConfigHome(env), MANAGED_SKILLS_DIRNAME);
}

/**
 * The workspace base the orchestration layer scans and the Fold translation
 * strips: `WORKSPACE_BASE_PATH` when set, else the conventional workspaces root.
 */
export function resolvePlayerOneWorkspaceBase(env: Env = process.env): string {
  const explicit = env.WORKSPACE_BASE_PATH?.trim();
  return explicit && explicit.length > 0 ? explicit : resolvePlayerOneWorkspacesDir(env);
}

/**
 * Translate a workspace path into the path Fold sees. The runtime has a
 * workspace at `<workspaceBase>/bay`; Fold's container mounts the same
 * directory under `FOLD_WORKSPACE_PREFIX` (for example `/data/workspaces`).
 * A path from another service is never yours to stat: anything Fold is told
 * about, or answers with, goes through here. Without a prefix, or for a path
 * outside the base, the local path is returned verbatim.
 *
 * The local path is usually PERSISTED: `knowledge/fold-manager.ts` derives it
 * from a `memory_systems.system_root` row and compares the result against a
 * Fold project's stored `root_path`. Rows written before the 2026-09-02
 * spelling flip say `~/.openclaw/...` and rows written after say `~/.easy/...`
 * -- for the same directory, since one is a symlink onto the other and no row
 * is ever rewritten. Both must translate to the SAME Fold path, or a healthy
 * binding reads as gone and the heal re-adopts the world; hence the prefix
 * match runs over `canon/path-spellings.ts` rather than the base alone. The
 * OUTPUT is unchanged for every path that matched before.
 */
export function toFoldPath(localPath: string, env: Env = process.env): string {
  const foldPrefix = env.FOLD_WORKSPACE_PREFIX?.trim();
  if (!foldPrefix) {
    return localPath;
  }

  const base = resolvePlayerOneWorkspaceBase(env);
  const relative = stripHomeSpellingPrefix(base, localPath, env); // e.g. "/bay"
  if (relative === undefined) {
    return localPath;
  }

  return path.posix.join(foldPrefix, relative);
}

/**
 * The inverse of `toFoldPath`: the local path of a path Fold answers with, or
 * undefined when this host holds no copy of it. A Fold root under
 * `FOLD_WORKSPACE_PREFIX` is a workspace Fold mounts from here; anything else
 * (Fold's own clone of a GitHub project under `/data/repos`, say) exists only
 * inside Fold. Without a prefix, Fold sees workspaces where the runtime does,
 * so a path under the workspace base is local and nothing else is.
 *
 * Decided from the mapping alone, never by statting: a path from another
 * service is not ours to stat (AGENTS.md). `fromFoldPath(toFoldPath(p)) === p`
 * for every `p` under the workspace base, pinned in `paths.test.ts`.
 */
export function fromFoldPath(foldPath: string, env: Env = process.env): string | undefined {
  const base = resolvePlayerOneWorkspaceBase(env);
  const normalised = path.posix.normalize(foldPath);
  const foldPrefix = env.FOLD_WORKSPACE_PREFIX?.trim();
  if (!foldPrefix) {
    // Either spelling of the config home, and never the filesystem.
    return relativeWithin(base, normalised, { env, realpath: false }) === null ? undefined : normalised;
  }
  const relative = path.posix.relative(path.posix.normalize(foldPrefix), normalised);
  if (relative.startsWith("..") || path.posix.isAbsolute(relative)) {
    return undefined;
  }
  return path.posix.join(base, relative);
}

/* ------------------------------------------------------------------------- *
 * The two spellings of one tree, and the comparison API built on them.
 *
 * ONE API, because the fleet had about fifty of them. Every module that needed
 * to ask "is this path inside that root" grew its own three-line helper --
 * `isPathInside`, `pathIsWithin`, `isInside`, `isInsideDirectory`,
 * `relativePathInside`, `comparablePath`, `normaliseLocalPath`, `samePath`, a
 * bare `startsWith(root + sep)` -- and each answered a slightly different
 * question. Deploy 93 (mai, 2026-09-02) is what that costs: the runtime
 * refused to start because ONE of them compared
 * `/home/.../.1p/hooks/transforms` against
 * `/home/.../.1p/hooks/transforms` and called them different directories.
 *
 * They are not different directories. Since the 2026-09-02 resolver ruling the
 * Easy name wins wherever it exists, and on every migrated host `~/.openclaw`
 * is a symlink onto `~/.1p`. So the config home has TWO SPELLINGS: a path
 * persisted or configured before the flip carries the old one, anything
 * derived now carries the new one, and comparing those as bytes is the bug.
 *
 * THE CONTRACT. Each comparison answers in three steps and stops at the first
 * that succeeds:
 *
 *   1. LEXICAL, on `path.resolve`d inputs. Byte-for-byte what the fifty local
 *      helpers did, so every answer they gave, this gives -- and where they
 *      returned a remainder, this returns the same remainder.
 *   2. HOME SPELLINGS. The base is retried under every other spelling of the
 *      config home. This applies ONLY to a path under `<home>/<state-dirname>`:
 *      a tenant's `/data/state`, a `WORKSPACE_BASE_PATH` override, a workspace
 *      on its own volume and every unrelated root have exactly one spelling and
 *      behave as they always did.
 *   3. REALPATH, only when the first two failed AND both sides resolve on
 *      disk, through `infra/boundary-path.ts`'s segment walk -- the one that
 *      keeps working when the tail of the path does not exist yet, which is
 *      what `agent-protected-path.ts` relies on. It can only ever turn a "no"
 *      into a "yes", and only when the two paths name literally the same entry:
 *      another symlink, a bind mount, a `/var` that is really `/private/var`.
 *      A caller for which that is wrong passes `{ realpath: false }`; a caller
 *      that already canonicalised both sides gets this step as a no-op.
 *
 * The order is what keeps the hot paths cheap: no syscall is made unless a
 * comparison was about to fail.
 *
 * NOT FOR TRAVERSAL GUARDS, where both sides come from one string in one call
 * -- a caller-supplied relative path joined onto a root the same function just
 * built. Those ask "did this input escape", not "are these two routes to one
 * tree", and they stay strict and lexical. `pnpm lint:path-comparison` allows
 * those by name.
 *
 * AND: take the remainder from `relativeWithin`, never from `isWithin` plus a
 * separate `path.relative`. Asking twice gives a correct "yes" and a remainder
 * that climbs out of the tree -- containment matched the twin spelling, the
 * remainder was measured against the original, and the caller receives
 * `../../.1p/workspaces/bay/notes.txt`.
 *
 * ## What must NOT be normalised: `toFoldPath`'s OUTPUT
 *
 * Every comparison here is spelling-safe. `toFoldPath` below is not a
 * comparison: its result is a WIRE VALUE, written into Fold as a project's
 * `root_path` and held there. Normalising the output -- picking one spelling
 * for a host with no `FOLD_WORKSPACE_PREFIX`, where the local path is returned
 * verbatim today -- would make every binding Fold already holds read as a
 * root that moved, and the heal would relocate and re-index the world. That is
 * the precise failure this module exists to prevent, so the asymmetry is
 * deliberate: the OUTPUT stays byte-identical, and the CONSUMERS
 * (`knowledge/fold-manager.ts` foldPathEquals / foldPathContains,
 * `knowledge/fold-heal.ts`) compare it through the API in both modes.
 * Approved by the coordinator, 2026-09-02. Do not "fix" it.
 * ------------------------------------------------------------------------- */

/** Every dirname the config home has ever had, Player One first. */
const STATE_DIRNAMES: readonly string[] = [PLAYER_ONE_STATE_DIRNAME, NEW_STATE_DIRNAME, ...LEGACY_STATE_DIRNAMES];

/**
 * The same path written under each spelling of the config home, the given one
 * first. A path that is not under `<home>/<state-dirname>` has exactly one
 * spelling and is returned alone.
 */
export function homeSpellingVariants(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string[] {
  const home = resolveRequiredHomeDir(env, homedir);
  for (const dirname of STATE_DIRNAMES) {
    const root = path.join(home, dirname);
    if (target !== root && !target.startsWith(root + path.sep)) {
      continue;
    }
    const rest = target.slice(root.length);
    return [
      target,
      ...STATE_DIRNAMES.filter((other) => other !== dirname).map((other) => path.join(home, other) + rest),
    ];
  }
  return [target];
}

/**
 * `candidate` with `base` (in EITHER spelling) removed from the front, or
 * `undefined` when it is under neither.
 *
 * The given spelling is tried first and byte-for-byte as it always was -- a
 * plain `startsWith` with no separator guard -- so every path that matched
 * before this module existed matches identically now, and the remainder it
 * returns is the same string. The twin spellings are tried only afterwards,
 * which makes this purely additive: the only new answers are for paths that
 * used to be missed.
 */
export function stripHomeSpellingPrefix(
  base: string,
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string | undefined {
  for (const spelling of homeSpellingVariants(base, env, homedir)) {
    if (candidate.startsWith(spelling)) {
      return candidate.slice(spelling.length);
    }
  }
  return undefined;
}

export type PathCompareOptions = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  /**
   * Consult the filesystem when the lexical and spelling steps both fail
   * (default true). Set false for a comparison that must stay pure string --
   * a decision about how a path was WRITTEN rather than where it points.
   */
  realpath?: boolean;
};

const comparingOnWindows = process.platform === "win32";

/** Resolve for comparison; case-folded and separator-normalised on Windows. */
function comparablePath(value: string): string {
  return comparingOnWindows ? normalizeWindowsPathForComparison(path.win32.resolve(value)) : path.resolve(value);
}

/** The remainder of `candidate` under `base`, or null when it is not under it. */
function lexicalRelative(base: string, candidate: string): string | null {
  const relative = comparingOnWindows ? path.win32.relative(base, candidate) : path.relative(base, candidate);
  if (relative === "") {
    return "";
  }
  const absolute = comparingOnWindows ? path.win32.isAbsolute(relative) : path.isAbsolute(relative);
  if (absolute) {
    return null;
  }
  const sep = comparingOnWindows ? "\\" : path.sep;
  return relative === ".." || relative.startsWith(`..${sep}`) ? null : relative;
}

/**
 * `candidate` relative to `base`, matching `base` in either spelling of the
 * config home and, failing that, through the filesystem. `""` means the
 * candidate IS the base; `null` means it is not inside it.
 */
export function relativeWithin(base: string, candidate: string, options: PathCompareOptions = {}): string | null {
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir;
  const target = comparablePath(candidate);

  const direct = lexicalRelative(comparablePath(base), target);
  if (direct !== null) {
    return direct;
  }

  for (const spelling of homeSpellingVariants(path.resolve(base), env, homedir)) {
    const viaSpelling = lexicalRelative(comparablePath(spelling), target);
    if (viaSpelling !== null) {
      return viaSpelling;
    }
  }

  if (options.realpath === false) {
    return null;
  }
  const baseCanonical = resolvePathViaExistingAncestorSync(base);
  const candidateCanonical = resolvePathViaExistingAncestorSync(candidate);
  return lexicalRelative(comparablePath(baseCanonical), comparablePath(candidateCanonical));
}

/** Is `candidate` `base` itself, or inside it? */
export function isWithin(base: string, candidate: string, options: PathCompareOptions = {}): boolean {
  return relativeWithin(base, candidate, options) !== null;
}

/** Are `a` and `b` the same path? */
export function isSamePath(a: string, b: string, options: PathCompareOptions = {}): boolean {
  return relativeWithin(a, b, options) === "";
}

/**
 * The root that contains `candidate`, with the remainder measured against it.
 *
 * The LONGEST containing root wins, which is what makes a nested Workspace own
 * its own subtree instead of the parent claiming it. The root comes back as it
 * was given, never rewritten: a persisted row keeps its own spelling.
 *
 * For callers whose roots are plain strings. The two longest-match callers in
 * this tree -- `events/workspace-watcher.ts` and
 * `knowledge/memory-space-provider.ts` -- need the ROW the root came from, not
 * the root, so they loop over `relativeWithin` instead; the rule they must
 * obey is the same one, that the answer and the remainder come from one call.
 */
export function findContaining(
  roots: readonly string[],
  candidate: string,
  options: PathCompareOptions = {},
): { root: string; relative: string } | null {
  let best: { root: string; relative: string } | null = null;
  for (const root of roots) {
    const relative = relativeWithin(root, candidate, options);
    if (relative === null) {
      continue;
    }
    if (!best || comparablePath(root).length > comparablePath(best.root).length) {
      best = { root, relative };
    }
  }
  return best;
}
