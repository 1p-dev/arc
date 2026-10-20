import fs from "node:fs/promises";
import path from "node:path";
import { isWithin } from "../../canon/paths.js";
import { readGitWorkTree, type GitWorkTree } from "./git-index.js";

/**
 * The facts the gate gathers about one target itself, without running
 * anything: what it is (lstat), where a link leads (readlink, realpath), what
 * the delete would actually remove, whether that is inside the agent's
 * workspace, roughly how much is under it, and what git knows about it. The
 * walk is bounded by a shared budget of entries and a deadline, and says when
 * it stopped early.
 */

export type TargetKind = "file" | "directory" | "symlink" | "other";

export type ContentCount = {
  files: number;
  directories: number;
  bytes: number;
  /** Git repositories (a `.git` entry) found under it, whose history goes with it. */
  repositories: number;
  /** False when the walk stopped at its bound, so these are lower limits. */
  complete: boolean;
};

export type GitFacts =
  | {
      root: string;
      /** The delete takes the repository itself, history included. */
      removesRepository: boolean;
      tracked: number;
      /** Tracked files whose size or modification time differ from the index: uncommitted changes. */
      changed: number;
      /** Tracked files the index lists here that are already gone: uncommitted deletions. */
      missing: number;
      /** Files git does not track here, ignored ones included: git cannot bring these back. */
      untracked: number;
      complete: boolean;
    }
  | { root?: string; unknown: string };

export type TargetFacts = {
  /** The operand as the agent wrote it. */
  operand: string;
  /** The absolute path it names. */
  path: string;
  /** What the delete would remove: the link itself, or, for a path ending in `/`, what it leads to. */
  removes: string;
  exists: boolean;
  kind?: TargetKind;
  symlink?: { destination: string; resolves?: string };
  inWorkspace: boolean;
  contents?: ContentCount;
  git?: GitFacts;
  /** `device:inode` of what the path names, "absent" when nothing is there. */
  identity: string;
  /** The pattern it was matched from. */
  pattern?: string;
};

/** The shared bound on how much the gate reads. */
export type WalkBudget = { entriesLeft: number; signal: AbortSignal };

function kindOf(stat: import("node:fs").Stats): TargetKind {
  return stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
}

/**
 * What `rm` removes for `rawPath` (absolute, not normalized): the named entry
 * in its parent's real folder, or the tree a link leads to when the path ends
 * in `/`. Resolved through the filesystem, so a `link/..` climbs from where the
 * link leads, as the kernel would.
 */
async function removedPath(rawPath: string, normalized: string): Promise<string> {
  const trailingSlash = /\/\.?$/u.test(rawPath) && normalized !== "/";
  if (trailingSlash) {
    return await fs.realpath(rawPath).catch(() => normalized);
  }
  const trimmed = rawPath.replace(/\/+$/u, "");
  const parent = trimmed.slice(0, trimmed.lastIndexOf("/")) || "/";
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const realParent = await fs.realpath(parent).catch(() => null);
  return realParent === null ? normalized : path.join(realParent, name);
}

export function isInsideAny(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isWithin(root, candidate, { realpath: false }));
}

type WalkVisitor = (relative: string, stat: import("node:fs").Stats) => void;

/** Count what is under `root` without following links, within the budget. */
async function countContents(root: string, budget: WalkBudget, visit?: WalkVisitor): Promise<ContentCount> {
  const count: ContentCount = { files: 0, directories: 0, bytes: 0, repositories: 0, complete: true };
  const stack = [""];
  while (stack.length > 0) {
    if (budget.signal.aborted || budget.entriesLeft <= 0) {
      count.complete = false;
      break;
    }
    const relative = stack.pop() ?? "";
    let names: string[];
    try {
      names = await fs.readdir(path.join(root, relative));
    } catch {
      continue;
    }
    for (const name of names) {
      if (budget.signal.aborted || budget.entriesLeft <= 0) {
        count.complete = false;
        break;
      }
      budget.entriesLeft -= 1;
      const child = relative === "" ? name : `${relative}/${name}`;
      const stat = await fs.lstat(path.join(root, child)).catch(() => null);
      if (!stat) {
        continue;
      }
      if (name === ".git") {
        count.repositories += 1;
      }
      if (stat.isDirectory()) {
        count.directories += 1;
        stack.push(child);
      } else {
        count.files += 1;
        count.bytes += stat.isFile() ? stat.size : 0;
      }
      visit?.(child, stat);
    }
  }
  return count;
}

function gitRelative(tree: GitWorkTree, absolute: string): string {
  return path.relative(tree.root, absolute).split(path.sep).join("/");
}

/** Gather the facts for one target. `rawPath` is the absolute path before normalization. */
export async function gatherTargetFacts(params: {
  operand: string;
  rawPath: string;
  workspaceRoots: readonly string[];
  budget: WalkBudget;
  pattern?: string;
}): Promise<TargetFacts> {
  const normalized = path.resolve(params.rawPath);
  const removes = await removedPath(params.rawPath, normalized);
  const facts: TargetFacts = {
    operand: params.operand,
    path: normalized,
    removes,
    exists: false,
    inWorkspace: isInsideAny(params.workspaceRoots, normalized) && isInsideAny(params.workspaceRoots, removes),
    identity: "absent",
    ...(params.pattern ? { pattern: params.pattern } : {}),
  };
  const stat = await fs.lstat(normalized).catch(() => null);
  if (!stat) {
    return facts;
  }
  facts.exists = true;
  facts.kind = kindOf(stat);
  facts.identity = `${stat.dev}:${stat.ino}`;
  if (stat.isSymbolicLink()) {
    const destination = await fs.readlink(normalized).catch(() => "");
    const resolves = await fs.realpath(normalized).catch(() => undefined);
    facts.symlink = { destination, ...(resolves ? { resolves } : {}) };
  }
  const removed = await fs.lstat(removes).catch(() => null);
  if (!removed) {
    return facts;
  }
  const git = await readGitWorkTree(removes, params.budget.signal).catch(
    (error: unknown): { ok: false; root?: string; reason: string } => ({
      ok: false,
      reason: `the index could not be read (${String(error)})`,
    }),
  );
  const tree = git?.ok ? git.tree : undefined;
  const seen = new Set<string>();
  let changed = 0;
  let untracked = 0;
  const judge = (absolute: string, entry: import("node:fs").Stats) => {
    if (!tree || entry.isDirectory()) {
      return;
    }
    const key = gitRelative(tree, absolute);
    // A repository's own folder is no work tree file.
    if (key.split("/").includes(".git")) {
      return;
    }
    const indexed = tree.entries.get(key);
    if (!indexed) {
      untracked += 1;
      return;
    }
    seen.add(key);
    // The index keeps 32 bits of each; compare in the same width. An entry
    // git wrote in the same second as the file changed is "racily clean" and
    // has its size zeroed, so it reads as changed here: the safe side.
    const size = entry.size % 2 ** 32;
    if (indexed.size !== size || indexed.mtimeSeconds !== Math.floor(entry.mtimeMs / 1000) % 2 ** 32) {
      changed += 1;
    }
  };
  if (removed.isDirectory()) {
    facts.contents = await countContents(removes, params.budget, (relative, entry) =>
      judge(path.join(removes, relative), entry),
    );
  } else {
    judge(removes, removed);
  }
  if (git && !git.ok) {
    facts.git = { ...(git.root ? { root: git.root } : {}), unknown: git.reason };
  } else if (tree) {
    const complete = facts.contents?.complete ?? true;
    facts.git = {
      root: tree.root,
      removesRepository: isWithin(removes, tree.root, { realpath: false }),
      tracked: tree.entries.size,
      changed,
      missing: complete ? [...tree.entries.keys()].filter((key) => !seen.has(key)).length : 0,
      untracked,
      complete,
    };
  }
  return facts;
}
