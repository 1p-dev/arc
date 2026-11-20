/**
 * The shape `pinned-tree.ts` and `pinned-copy.ts` walk a folder through (`TreeFolder`), so each walk is written once
 * over two ways of reaching a folder's entries:
 *
 * - **Held** (`pinned-tree-held.ts`), where the pin holds a descriptor (Linux with /proc, where the runtime runs). Each
 *   folder is opened through the descriptor of the folder above it with `O_DIRECTORY | O_NOFOLLOW`, proven to be the
 *   folder just looked at (device and inode), and every entry is looked at, opened, created or removed through
 *   `/proc/self/fd/<fd>/<name>`, never by a joined path, so a swap of any name above it cannot redirect it. This closes
 *   the race.
 * - **Checked** (`pinned-tree-checked.ts`), where the pin holds none (macOS, Windows, a Linux without /proc): Node
 *   cannot act relative to a held folder there. The house rule from the 4.0.28 containment work applies
 *   (engram/inbox/2026-11-14-workspace-containment-pinning.md, "Limits, stated"): paths are built from the folder's real
 *   path and listed names, and the folder is re-checked before each call that touches an entry: a real folder by
 *   `lstat`, the same device and inode as first seen, and `realpath` still the path built. That narrows the window to
 *   the gap between a check and the call after it; it does not close it.
 *
 * In both, a link is never followed: it is looked at, removed or copied as the link it is. An entry that is no longer
 * what was seen refuses with `workspace_directory_changed`, which is logged once per refused walk
 * (`evt=workspace-tree-changed`). Names are bytes (`Buffer`), as the kernel has them, so a name that is not valid UTF-8
 * is removed and copied like any other.
 */

import { constants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, rmdir, unlink } from "node:fs/promises";
import { createSubsystemLogger } from "../logging/subsystem.js";

export const TREE_CHANGED = "workspace_directory_changed";

/** O_NOFOLLOW and O_NONBLOCK are undefined on Windows, where the checked walk's inode checks stand in for them. */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
/** A file a copy reads: never through a link as its last segment, never waiting on a FIFO. */
export const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
/** A file a copy writes: always new, so never an existing file and never through a link (O_EXCL does not follow one). */
export const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;

/** Logged once when a walk refuses because an entry changed under it: likely a link swapped in mid-walk. */
export const TREE_CHANGED_EVENT = "workspace-tree-changed";

const log = createSubsystemLogger("workspace-tree");

export type FolderIdentity = { dev: number; ino: number };

/** A folder a walk holds, and how it looks at, lists, opens, creates and removes the names in it. */
export type TreeFolder = {
  /** `name` in this folder as `lstat` sees it, without following it; rejects with ENOENT when it is not there. */
  lstat(name: Buffer): Promise<Stats>;
  list(): Promise<Buffer[]>;
  /** The folder `name`, which `seen` describes, held: null when it is gone; anything else in its place refuses. */
  open(name: Buffer, seen: Stats): Promise<TreeFolder | null>;
  /** The regular file `name`, which `seen` describes, open for reading without following a link. */
  openFile(name: Buffer, seen: Stats): Promise<{ handle: FileHandle; stats: Stats }>;
  /** Where the link `name` points, as bytes; the link is read, never followed. */
  readlink(name: Buffer): Promise<Buffer>;
  /** Makes the new folder `name` with `mode` (EEXIST when the name is taken) and holds it. */
  makeFolder(name: Buffer, mode: number): Promise<TreeFolder>;
  /** Creates the new file `name` for writing (EEXIST when the name is taken, a link included). */
  createFile(name: Buffer, mode: number): Promise<FileHandle>;
  /** Makes `name` a link to `target`. */
  symlink(target: Buffer, name: Buffer): Promise<void>;
  /** Sets this folder's own mode. */
  chmod(mode: number): Promise<void>;
  /** This folder's device and inode. */
  identity(): FolderIdentity;
  /** Removes `name`, which `seen` showed is not a folder, as itself. */
  unlink(name: Buffer, seen: Stats): Promise<void>;
  /** Removes the folder `name`, emptied. */
  rmdir(name: Buffer): Promise<void>;
  close(): Promise<void>;
};

export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function sameEntry(left: FolderIdentity, right: FolderIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** `name` in `folder`, or null when it is not there. */
export async function look(folder: TreeFolder, name: Buffer): Promise<Stats | null> {
  try {
    return await folder.lstat(name);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** The entry at `at`, as `lstat` sees it, or null when it is not there. */
export async function lookAt(at: Buffer): Promise<Stats | null> {
  try {
    return await lstat(at);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function unlinkEntry(at: Buffer): Promise<void> {
  try {
    await unlink(at);
  } catch (error) {
    // Gone already is done. A folder in its place since the look (EISDIR) is a swap.
    if (errorCode(error) === "EISDIR") {
      throw new Error(TREE_CHANGED, { cause: error });
    }
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

export async function rmdirEntry(at: Buffer): Promise<void> {
  try {
    await rmdir(at);
  } catch (error) {
    // Something other than the emptied folder has the name now (ENOTDIR: a link or a file).
    if (errorCode(error) === "ENOTDIR") {
      throw new Error(TREE_CHANGED, { cause: error });
    }
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

/** An opened file that is not the regular file `seen` described refuses; the handle is closed. */
export async function provenFile(
  handle: FileHandle,
  seen: FolderIdentity,
): Promise<{ handle: FileHandle; stats: Stats }> {
  const stats = await handle.stat();
  if (!stats.isFile() || !sameEntry(stats, seen)) {
    await handle.close();
    throw new Error(TREE_CHANGED);
  }
  return { handle, stats };
}

/** Runs one walk and logs its refusal, once, when an entry changed under it. Never logs a name. */
export async function loggingTreeChange<T>(
  op: "remove" | "copy" | "measure",
  via: "held" | "checked",
  walk: () => Promise<T>,
): Promise<T> {
  try {
    return await walk();
  } catch (error) {
    if ((error as Error | undefined)?.message === TREE_CHANGED) {
      log.warn(`evt=${TREE_CHANGED_EVENT} op=${op} walk=${via}; an entry changed under the walk, which refused`);
    }
    throw error;
  }
}
