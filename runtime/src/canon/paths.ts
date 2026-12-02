/**
 * Canon fact: where the platform's trees are.
 *
 * Player One keeps two roots on purpose, and they coincide only on bare metal:
 *
 *   the STATE DIR   -- `PLAYER_ONE_STATE_DIR`, else the config home. Mutable
 *                      runtime state: the live config file, per-agent
 *                      registration and session stores, the databases.
 *                      `/data/state` on a k8s tenant, the config home on mai.
 *   the CONFIG HOME -- `~/.1p` under the effective home (`PLAYER_ONE_HOME`,
 *                      else HOME). The intentionally HOME-managed trees:
 *                      workspaces, synced and custom skills, skill-data, agent
 *                      templates, extensions, the canonical auth store.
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

import os from "node:os";
import path from "node:path";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { normalizeWindowsPathForComparison } from "../infra/path-guards.js";
import { resolveCanonicalConfigPath, resolveConfigHome, resolveStateDir } from "./config-path.js";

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
/** `<root>/browser/<profile>/user-data` -- managed Chromium profiles. */
export const BROWSER_DIRNAME = "browser";

/**
 * The state dir: `PLAYER_ONE_STATE_DIR` (trimmed, `~`-expanded, resolved), else
 * `~/.1p`. Delegates to the config-location fact.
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
 * resolved), else `<stateDir>/1p.json`.
 */
export function resolvePlayerOneConfigPath(env: Env = process.env): string {
  return resolveCanonicalConfigPath(env);
}

/**
 * The config home, `~/.1p` under the effective home (`PLAYER_ONE_HOME`, else
 * HOME, else the OS home). NOT the state dir: on a k8s tenant the two diverge,
 * and mixing them up stays invisible until it reaches one.
 */
export function resolvePlayerOneConfigHome(env: Env = process.env, homedir: () => string = os.homedir): string {
  return resolveConfigHome(() => resolveRequiredHomeDir(env, homedir));
}

/**
 * The config home under a home directory the caller has ALREADY resolved.
 *
 * For the callers that are handed an explicit home and must not let the
 * environment override it -- `config/credential-paths.ts` resolves the legacy
 * credentials root from a home a scoped run supplies, and passing that through
 * `resolvePlayerOneConfigHome` would let HOME win over it (#553).
 */
export function playerOneConfigHomeUnder(home: string): string {
  return resolveConfigHome(() => home);
}

/** A path under the config home. */
export function playerOneConfigHomePath(...segments: string[]): string {
  return path.join(resolvePlayerOneConfigHome(), ...segments);
}

/** A file that belongs under the config home. Creates nothing. */
export function resolveConfigHomeFile(
  name: string,
  env: Env = process.env,
  homedir: () => string = os.homedir,
): string {
  return path.join(resolvePlayerOneConfigHome(env, homedir), name);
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
 * `<configHome>/browser`: where the DEFAULT browser profile's data is minted
 * (`browser/config.ts` `ensureDefaultProfile`), and has been since 2026-09-02.
 */
export function resolvePlayerOneDefaultBrowserRoot(env: Env = process.env): string {
  return path.join(resolvePlayerOneConfigHome(env), BROWSER_DIRNAME);
}

/**
 * `<stateDir>/browser`: where every other managed profile's data goes when its
 * config row names no directory (`browser/chrome.ts`
 * `resolvePlayerOneUserDataDir`).
 */
export function resolvePlayerOneBrowserProfilesRoot(env: Env = process.env): string {
  return path.join(resolvePlayerOneStateDir(env), BROWSER_DIRNAME);
}

/**
 * The managed browser roots: every directory a managed Chromium profile is
 * minted under, and so the one answer to "is this Chromium ours". The idle
 * sweeper, the orphan reaper, the verified Chrome-MCP close, resource
 * diagnostics and the agent's `sessions` view all ask it.
 *
 * ONE root on bare metal, where the two coincide; TWO on a k8s tenant
 * (`/home/node/.1p/browser` for the default profile, `/data/state/browser` for
 * the rest). The split is the reason this exists: on 2026-09-02 the default
 * profile moved to the config home while every ownership check kept joining
 * `"browser"` onto the runtime's `CONFIG_DIR` (the state dir on a tenant). The
 * default profile's idle Chromium was then never proved ours on a pod, so the
 * sweeper never released it, while mai, where the roots coincide, stayed green.
 *
 * Never collapse this to one root by moving a profile: its directory holds the
 * profile's logins. Call it; never hold it.
 */
export function resolvePlayerOneManagedBrowserRoots(env: Env = process.env): string[] {
  const defaultRoot = resolvePlayerOneDefaultBrowserRoot(env);
  const profilesRoot = resolvePlayerOneBrowserProfilesRoot(env);
  return isSamePath(defaultRoot, profilesRoot, { realpath: false }) ? [defaultRoot] : [defaultRoot, profilesRoot];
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
 * Fold project's stored `root_path`.
 */
export function toFoldPath(localPath: string, env: Env = process.env): string {
  const foldPrefix = env.FOLD_WORKSPACE_PREFIX?.trim();
  if (!foldPrefix) {
    return localPath;
  }

  const base = resolvePlayerOneWorkspaceBase(env);
  if (!localPath.startsWith(base)) {
    return localPath;
  }

  return path.posix.join(foldPrefix, localPath.slice(base.length)); // e.g. "/bay"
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
    // Never the filesystem.
    return relativeWithin(base, normalised, { realpath: false }) === null ? undefined : normalised;
  }
  const relative = path.posix.relative(path.posix.normalize(foldPrefix), normalised);
  if (relative.startsWith("..") || path.posix.isAbsolute(relative)) {
    return undefined;
  }
  return path.posix.join(base, relative);
}

/* ------------------------------------------------------------------------- *
 * The comparison API.
 *
 * ONE API, because the fleet had about fifty of them. Every module that needed
 * to ask "is this path inside that root" grew its own three-line helper --
 * `isPathInside`, `pathIsWithin`, `isInside`, `isInsideDirectory`,
 * `relativePathInside`, `comparablePath`, `normaliseLocalPath`, `samePath`, a
 * bare `startsWith(root + sep)` -- and each answered a slightly different
 * question.
 *
 * THE CONTRACT. Each comparison answers in two steps and stops at the first
 * that succeeds:
 *
 *   1. LEXICAL, on `path.resolve`d inputs. Byte-for-byte what the fifty local
 *      helpers did, so every answer they gave, this gives -- and where they
 *      returned a remainder, this returns the same remainder.
 *   2. REALPATH, only when the first failed AND both sides resolve on disk,
 *      through `infra/boundary-path.ts`'s segment walk -- the one that keeps
 *      working when the tail of the path does not exist yet, which is what
 *      `agent-protected-path.ts` relies on. It can only ever turn a "no" into a
 *      "yes", and only when the two paths name literally the same entry: a
 *      symlink, a bind mount, a `/var` that is really `/private/var`. A caller
 *      for which that is wrong passes `{ realpath: false }`; a caller that
 *      already canonicalised both sides gets this step as a no-op.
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
 * that climbs out of the tree when containment matched through a symlink.
 * ------------------------------------------------------------------------- */

export type PathCompareOptions = {
  /**
   * Consult the filesystem when the lexical step fails (default true). Set
   * false for a comparison that must stay pure string -- a decision about how
   * a path was WRITTEN rather than where it points.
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
 * `candidate` relative to `base`, lexically and, failing that, through the
 * filesystem. `""` means the candidate IS the base; `null` means it is not
 * inside it.
 */
export function relativeWithin(base: string, candidate: string, options: PathCompareOptions = {}): string | null {
  const direct = lexicalRelative(comparablePath(base), comparablePath(candidate));
  if (direct !== null) {
    return direct;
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
 * was given, never rewritten: a persisted row keeps its own bytes.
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

/**
 * Canonicalise a path through its nearest existing ancestor, synchronously.
 * Exported for hot callers (such as filesystem watchers) that resolve a root
 * once at setup so per-event lookups can stay inside `ContainingPathIndex`
 * without repeating `existsSync`/`realpathSync` per registered root.
 */
export function resolveCanonicalPathSync(targetPath: string): string {
  return resolvePathViaExistingAncestorSync(targetPath);
}

export type ContainingPathMatch<T> = {
  entry: T;
  root: string;
  relative: string;
};

export type ContainingPathIndexOptions = {
  /** Consult the filesystem for symlink aliases (default true). */
  realpath?: boolean;
  /**
   * Tie/longest-root metric when multiple roots contain `candidate`:
   * - `"raw"` (default): longer raw `root.length` wins (preserves watcher longest-match order).
   * - `"comparable"`: longer `comparablePath(root).length` wins (matches `findContaining`).
   */
  rankBy?: "raw" | "comparable";
};

export type ContainingPathMatchOptions = {
  /** Exclude exact root matches (`relative === ""`). Default false. */
  excludeSelf?: boolean;
  /**
   * Pre-canonicalised form of `candidate` when the caller already knows it
   * (e.g. an unlink under a `followSymlinks: false` watch root whose own
   * canonical path was resolved once). Avoids per-event filesystem syscalls.
   */
  canonicalCandidate?: string;
};

export type ContainingPathIndex<T> = {
  readonly size: number;
  readonly hasCanonicalAlias: boolean;
  match(candidate: string, options?: ContainingPathMatchOptions): ContainingPathMatch<T> | null;
};

type IndexedContainingEntry<T> = {
  entry: T;
  root: string;
  lexicalKey: string;
  canonicalKey: string;
  rankLen: number;
  order: number;
};

function parentComparableDir(value: string): string {
  if (comparingOnWindows) {
    return path.win32.dirname(value);
  }
  if (value === "/") {
    return "/";
  }
  const idx = value.lastIndexOf("/");
  return idx <= 0 ? "/" : value.slice(0, idx);
}

function isBetterIndexedMatch<T>(
  candidate: IndexedContainingEntry<T>,
  current: IndexedContainingEntry<T> | null,
): boolean {
  if (!current) {
    return true;
  }
  if (candidate.rankLen !== current.rankLen) {
    return candidate.rankLen > current.rankLen;
  }
  return candidate.order < current.order;
}

function lookupBestPrefix<T>(
  map: Map<string, IndexedContainingEntry<T>>,
  pathKey: string,
  excludeSelf: boolean,
): IndexedContainingEntry<T> | null {
  let cursor: string | null = pathKey;
  if (excludeSelf) {
    const parent = parentComparableDir(cursor);
    cursor = parent === cursor ? null : parent;
  }
  let best: IndexedContainingEntry<T> | null = null;
  while (cursor !== null) {
    const hit = map.get(cursor);
    if (hit && isBetterIndexedMatch(hit, best)) {
      best = hit;
    }
    const parent = parentComparableDir(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return best;
}

/**
 * Pre-indexed longest-containing-root matcher over a set of roots.
 *
 * Semantically identical to looping `relativeWithin(getRoot(entry), candidate)`
 * and keeping the longest matching root (first entry wins exact ties), including
 * symlink aliases and paths under deleted trees, while replacing O(N) per-lookup
 * `existsSync`/`realpathSync` calls with O(path depth) Map lookups:
 * - each root is canonicalised once when the index is built;
 * - each lookup walks `candidate`'s ancestor segments in the lexical and
 *   canonical maps, canonicalising `candidate` at most once (or zero times when
 *   `canonicalCandidate` is supplied or no higher-ranked canonical match exists).
 */
export function createContainingPathIndex<T>(
  entries: readonly T[],
  getRoot: (entry: T) => string,
  options: ContainingPathIndexOptions = {},
): ContainingPathIndex<T> {
  const useRealpath = options.realpath !== false;
  const rankBy = options.rankBy ?? "raw";
  const lexicalMap = new Map<string, IndexedContainingEntry<T>>();
  const canonicalMap = new Map<string, IndexedContainingEntry<T>>();
  let hasCanonicalAlias = false;
  let maxRankLen = -1;
  let minOrderAtMaxRank = Number.POSITIVE_INFINITY;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const root = getRoot(entry);
    const lexicalKey = comparablePath(root);
    const canonicalKey = useRealpath ? comparablePath(resolvePathViaExistingAncestorSync(root)) : lexicalKey;
    if (canonicalKey !== lexicalKey) {
      hasCanonicalAlias = true;
    }
    const rankLen = rankBy === "comparable" ? lexicalKey.length : root.length;
    if (rankLen > maxRankLen) {
      maxRankLen = rankLen;
      minOrderAtMaxRank = i;
    } else if (rankLen === maxRankLen && i < minOrderAtMaxRank) {
      minOrderAtMaxRank = i;
    }
    const indexed: IndexedContainingEntry<T> = {
      entry,
      root,
      lexicalKey,
      canonicalKey,
      rankLen,
      order: i,
    };
    const existingLex = lexicalMap.get(lexicalKey);
    if (isBetterIndexedMatch(indexed, existingLex ?? null)) {
      lexicalMap.set(lexicalKey, indexed);
    }
    if (useRealpath) {
      const existingCanon = canonicalMap.get(canonicalKey);
      if (isBetterIndexedMatch(indexed, existingCanon ?? null)) {
        canonicalMap.set(canonicalKey, indexed);
      }
    }
  }

  return {
    size: entries.length,
    hasCanonicalAlias,
    match(candidate: string, matchOptions: ContainingPathMatchOptions = {}): ContainingPathMatch<T> | null {
      if (entries.length === 0) {
        return null;
      }
      const excludeSelf = matchOptions.excludeSelf === true;
      const candidateKey = comparablePath(candidate);
      const lexicalHit = lookupBestPrefix(lexicalMap, candidateKey, excludeSelf);

      if (!useRealpath) {
        if (!lexicalHit) {
          return null;
        }
        const relative = lexicalRelative(lexicalHit.lexicalKey, candidateKey);
        return relative === null ? null : { entry: lexicalHit.entry, root: lexicalHit.root, relative };
      }

      // If the lexical hit already holds the global maximum rank (and earliest
      // tie-break order), no canonical-only entry can beat it, and its own
      // `relativeWithin` always takes the lexical branch first.
      if (lexicalHit && lexicalHit.rankLen === maxRankLen && lexicalHit.order === minOrderAtMaxRank) {
        const relative = lexicalRelative(lexicalHit.lexicalKey, candidateKey);
        return relative === null ? null : { entry: lexicalHit.entry, root: lexicalHit.root, relative };
      }

      const canonicalCandidateKey =
        matchOptions.canonicalCandidate !== undefined
          ? matchOptions.canonicalCandidate === candidate
            ? candidateKey
            : comparablePath(matchOptions.canonicalCandidate)
          : comparablePath(resolvePathViaExistingAncestorSync(candidate));
      const canonicalHit =
        canonicalCandidateKey === candidateKey && !hasCanonicalAlias
          ? lexicalHit
          : lookupBestPrefix(canonicalMap, canonicalCandidateKey, excludeSelf);

      const winner = canonicalHit && isBetterIndexedMatch(canonicalHit, lexicalHit) ? canonicalHit : lexicalHit;
      if (!winner) {
        return null;
      }
      // Match `relativeWithin`: prefer the lexical remainder whenever the
      // winning entry also contains `candidate` lexically.
      const directRelative = lexicalRelative(winner.lexicalKey, candidateKey);
      if (directRelative !== null && (!excludeSelf || directRelative !== "")) {
        return { entry: winner.entry, root: winner.root, relative: directRelative };
      }
      const canonicalRelative = lexicalRelative(winner.canonicalKey, canonicalCandidateKey);
      if (canonicalRelative === null || (excludeSelf && canonicalRelative === "")) {
        return null;
      }
      return { entry: winner.entry, root: winner.root, relative: canonicalRelative };
    },
  };
}
