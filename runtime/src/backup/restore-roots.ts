// Where a full restore stages and where its files land.
//
// The `instance` part carries files under three roots: `state` is
// `resolveEasyStateDir()`, `home` is `resolveEasyConfigHome()`, and `cfg` is
// `resolveConfigDir()`, which is the state dir when `EASY_STATE_DIR` is set
// and the config home otherwise. On a Kubernetes tenant the state dir and the
// config home are two mounts of one volume, and `rename` across mounts fails
// with EXDEV, so each root stages on itself (`<root>/.restore/<importId>/`) and
// `cfg` is resolved to one of the two before the journal is written.
//
// Light on purpose: the boot step imports it before any store opens.

import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { relativeWithin, resolveEasyConfigHome, resolveEasyStateDir } from "../canon/paths.js";
import { resolveConfigDir } from "../utils.js";
import { isSafeRelativePath, type InstanceRoot, type RestoreRoot } from "./full-contracts.js";

/** The two filesystem roots a restore writes under, and which of them the config dir is. */
export interface RestoreRootDirs {
  state: string;
  home: string;
  /** Which of the two `resolveConfigDir()` is on this instance. */
  cfg: RestoreRoot;
}

/** The target's roots, from the canon resolvers. */
export function resolveRestoreRoots(): RestoreRootDirs {
  const state = resolve(resolveEasyStateDir());
  const home = resolve(resolveEasyConfigHome());
  const cfg = resolve(resolveConfigDir()) === state ? "state" : "home";
  return { state, home, cfg };
}

/** The target root a carried store's root lands under. */
export function targetRootFor(root: InstanceRoot, roots: RestoreRootDirs): RestoreRoot {
  return root === "cfg" ? roots.cfg : root;
}

/** The directory of a target root. */
export function rootDir(root: RestoreRoot, roots: RestoreRootDirs): string {
  return root === "state" ? roots.state : roots.home;
}

/** The directory every restore's staging and journal live in, relative to a root: never backed up, never moved. */
export const RESTORE_DIRNAME = ".restore";

/**
 * Resolves a root-relative path under a root directory, refusing absolute
 * paths, traversal and anything that lands outside the root.
 */
export function resolveUnderRoot(dir: string, relPath: string): string {
  if (!isSafeRelativePath(relPath)) {
    throw new Error(`unsafe restore path: ${relPath}`);
  }
  const abs = resolve(dir, relPath);
  // The canon's containment: "" is the root itself, null is outside it.
  if (!relativeWithin(dir, abs)) {
    throw new Error(`restore path escapes its root: ${relPath}`);
  }
  return abs;
}

/** True when a root-relative path is inside the restore directory, which a restore never writes a carried file into. */
export function isRestoreInternalPath(relPath: string): boolean {
  // path-comparison-allow: a root-relative name from the archive against the fixed staging dirname, one spelling, no filesystem path involved.
  return relPath === RESTORE_DIRNAME || relPath.startsWith(`${RESTORE_DIRNAME}/`);
}

/**
 * Refuses a path under `dir` that passes through a symbolic link below the
 * root. Containment above is lexical, and `mkdir`, `rename` and opening a file
 * all follow a linked directory, so a link planted inside a root would carry a
 * restore's write out of it. The root itself may be a link (a mounted volume);
 * the path's last segment is not checked, because a rename replaces a link
 * there rather than following it, and a staged file is opened with
 * `O_NOFOLLOW`. Missing directories end the walk: whatever is created below
 * them is a real directory.
 */
export function assertNoSymlinkBelow(dir: string, abs: string): void {
  const segments = relative(dir, abs).split(/[\\/]/).filter(Boolean);
  let current = dir;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    let linked: boolean;
    try {
      linked = lstatSync(current).isSymbolicLink();
    } catch {
      return;
    }
    if (linked) {
      throw new Error(`restore path passes through a link: ${relative(dir, current)}`);
    }
  }
}

/** `mkdir -p` of a path's parent under a root, refusing a link on the way. */
export function mkdirParentUnderRoot(dir: string, abs: string): void {
  assertNoSymlinkBelow(dir, abs);
  mkdirSync(dirname(abs), { recursive: true });
}

/**
 * The hold marker, relative to the state root: present from the moment a full
 * restore is staged until Go live, and while it is there no channel account
 * starts and no hosted app autostarts (restore-hold.ts).
 */
export const RESTORE_HOLD_MARKER_PATH = `${RESTORE_DIRNAME}/hold.json`;

/** True while a restored instance waits for Go live. One `existsSync`: cheap enough for every channel start. */
export function isRestoreHoldActive(roots: Pick<RestoreRootDirs, "state"> = resolveRestoreRoots()): boolean {
  return existsSync(join(roots.state, RESTORE_HOLD_MARKER_PATH));
}

/** Writes a file and its directory entry durably: temp file, fsync, rename, fsync the directory. */
export function writeFileDurably(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, content, "utf-8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const dirFd = openSync(dirname(path), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // A platform that cannot fsync a directory still has the rename.
  }
}
