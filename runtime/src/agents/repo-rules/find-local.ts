/**
 * The repository rule files that apply to a folder on the gateway host.
 *
 * Walks up from the folder's real path to the NEAREST `.git` entry, a folder or
 * a file. A linked worktree has a `.git` file, and worktrees here sit inside
 * their main checkout (`<repo>/.worktrees/<task>`), so stopping at the first
 * `.git` above is what keeps a coder in a worktree from being pointed to the
 * main checkout's files. Every rule file on the way up counts: `ui/AGENTS.md`
 * as well as the root's.
 *
 * The access boundary (independent review of #127): a tool that may only touch
 * part of the disk -- a workspace tool's granted folder, a workspace-only
 * `read` -- passes that folder as `boundary`, and discovery never looks past
 * it. The repository root must be inside it, and so must every rule file; a
 * symlinked rule file is never named. A
 * grant to a sub-folder of a repository whose root is outside the grant
 * therefore gets no line, by design: the read was allowed, a look outside it
 * was not. Everything is compared on real paths, so two spellings of one
 * checkout are one repository, and a worktree's real path is its own.
 *
 * Answers are cached for `CACHE_MS` only, so a `git init`, a new rule file or a
 * deleted one shows within seconds. What a session has been told is kept apart
 * (`told.ts`).
 */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { isWithin } from "../../canon/paths.js";
import { REPO_RULE_FILE_NAMES, type RepoRuleFiles } from "./line.js";

const CACHE_MS = 5_000;
const MAX_CACHED_FOLDERS = 5_000;
const byFolder = new Map<string, { at: number; value: RepoRuleFiles | null }>();

export function findLocalRepoRules(
  folder: string | undefined,
  options: { boundary?: string; now?: number } = {},
): RepoRuleFiles | null {
  if (!folder) {
    return null;
  }
  const start = realOrNull(folder);
  if (!start) {
    return null;
  }
  let boundary: string | undefined;
  if (options.boundary !== undefined) {
    // A boundary that cannot be resolved admits nothing: fail closed.
    const real = realOrNull(options.boundary);
    if (!real || !isWithin(real, start, { realpath: false })) {
      return null;
    }
    boundary = real;
  }
  const now = options.now ?? Date.now();
  const key = `${boundary ?? ""}\0${start}`;
  const cached = byFolder.get(key);
  if (cached && now - cached.at < CACHE_MS) {
    return cached.value;
  }
  const value = walkToRepoRoot(start, boundary);
  if (byFolder.size >= MAX_CACHED_FOLDERS) {
    byFolder.clear();
  }
  byFolder.set(key, { at: now, value });
  return value;
}

function walkToRepoRoot(start: string, boundary: string | undefined): RepoRuleFiles | null {
  const onTheWay: string[] = [];
  let current = start;
  for (;;) {
    onTheWay.push(current);
    if (exists(nodePath.join(current, ".git"))) {
      const root = current;
      // Root first, then down to the folder, so the root's own file leads the line.
      const files = onTheWay
        .toReversed()
        .flatMap((dir) => REPO_RULE_FILE_NAMES.map((name) => nodePath.join(dir, name)))
        .filter((file) => ruleFileInside(file, root, boundary));
      return { root, files };
    }
    const parent = nodePath.dirname(current);
    if (parent === current || (boundary !== undefined && current === boundary)) {
      return null;
    }
    current = parent;
  }
}

/**
 * A regular file with one name -- not a symlink, not a hard link -- inside its
 * repository and the boundary. A
 * symlinked rule file is left out (re-review of #127): its link spelling and
 * its real path are two identities, so a whole read of it could be pointed
 * back at itself, and its target may lie anywhere. The folders on the way are
 * already real paths, so the name here is the file's one identity.
 */
function ruleFileInside(file: string, root: string, boundary: string | undefined): boolean {
  try {
    // A hard link is another name for a file that may live anywhere: refused,
    // as workspace_read_file refuses one (re-review 3 of #127).
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink > 1) {
      return false;
    }
    return (
      isWithin(root, file, { realpath: false }) &&
      (boundary === undefined || isWithin(boundary, file, { realpath: false }))
    );
  } catch {
    return false;
  }
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(nodePath.resolve(target));
  } catch {
    return null;
  }
}

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

export function resetLocalRepoRulesForTests(): void {
  byFolder.clear();
}
