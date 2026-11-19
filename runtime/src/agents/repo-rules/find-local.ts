/**
 * The repository rule files that apply to a folder on the gateway host.
 *
 * Walks up from the folder to the NEAREST `.git` entry, a folder or a file. A
 * linked worktree has a `.git` file, and worktrees here sit inside their main
 * checkout (`<repo>/.worktrees/<task>`), so stopping at the first `.git` above
 * is what keeps a coder in a worktree from being pointed to the main
 * checkout's files. Every rule file on the way up counts: `ui/AGENTS.md` as
 * well as the root's.
 *
 * Any file present counts, tracked or not. A folder in no repository has none.
 * Each folder's answer is cached, the empty one included, so a session that
 * runs a hundred commands in one folder reads the disk once.
 */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { REPO_RULE_FILE_NAMES, type RepoRuleFiles } from "./line.js";

const MAX_CACHED_FOLDERS = 5_000;
const byFolder = new Map<string, RepoRuleFiles | null>();

export function findLocalRepoRules(folder: string | undefined): RepoRuleFiles | null {
  if (!folder) {
    return null;
  }
  const start = nodePath.resolve(folder);
  const cached = byFolder.get(start);
  if (cached !== undefined) {
    return cached;
  }
  const found = walkToRepoRoot(start);
  if (byFolder.size >= MAX_CACHED_FOLDERS) {
    byFolder.clear();
  }
  byFolder.set(start, found);
  return found;
}

function walkToRepoRoot(start: string): RepoRuleFiles | null {
  const onTheWay: string[] = [];
  let current = start;
  for (;;) {
    onTheWay.push(current);
    if (exists(nodePath.join(current, ".git"))) {
      // Root first, then down to the folder, so the root's own file leads the line.
      const files = onTheWay
        .toReversed()
        .flatMap((dir) => REPO_RULE_FILE_NAMES.map((name) => nodePath.join(dir, name)))
        .filter(isFile);
      return { root: current, files };
    }
    const parent = nodePath.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function exists(target: string): boolean {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function resetLocalRepoRulesForTests(): void {
  byFolder.clear();
}
