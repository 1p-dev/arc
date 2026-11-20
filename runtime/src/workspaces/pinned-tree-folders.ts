/**
 * The two ways `pinned-tree.ts` reaches the entries of a folder it walks, behind one shape (`TreeFolder`), so the walk
 * itself is written once.
 *
 * - **Held** (`heldFolder`), where the pin holds a descriptor (Linux with /proc, where the runtime runs). Each folder is
 *   opened through the descriptor of the folder above it with `O_DIRECTORY | O_NOFOLLOW` (`openListedDirectoryAsync`),
 *   proven to be the folder just looked at (device and inode), and listed through its own `/proc/self/fd/<fd>`. Every
 *   entry is looked at, unlinked or removed through the descriptor of the folder that holds it, never by a joined path,
 *   so a swap of any name above it cannot redirect it. This closes the race.
 * - **Checked** (`checkedRoot`), where the pin holds none (macOS, Windows, a Linux without /proc): Node cannot act
 *   relative to a held folder there. The house rule from the 4.0.28 containment work applies
 *   (engram/inbox/2026-11-14-workspace-containment-pinning.md, "Limits, stated"): each path is built from the pin's real
 *   path and listed names, and the folder is re-checked before it is listed and before each entry in it is touched: a
 *   real folder by `lstat` (not a link), the same device and inode as first seen, and `realpath` still the path the walk
 *   built. That narrows the window to the gap between a check and the call after it; it does not close it.
 *
 * In both, an entry that is not a folder is unlinked, which never follows its last segment, so a link is removed as
 * itself and a hard link loses one name. An entry that is no longer what was seen refuses with
 * `workspace_directory_changed`.
 *
 * Names are listed as UTF-8 strings, which the descriptor helpers take. A name that is not valid UTF-8 cannot be named
 * back, so it stays, and removing its folder then fails with ENOTEMPTY; `fs.rm` listed names as bytes and removed it.
 */

import { realpath as realpathCallback, type Stats } from "node:fs";
import { chmod, lstat, readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isSamePath } from "../canon/paths.js";
import { descriptorPath } from "../knowledge/memory-space-descriptor-walk.js";
import { openListedDirectoryAsync } from "../knowledge/memory-space-safe-open.js";

export const TREE_CHANGED = "workspace_directory_changed";
const UNREADABLE = "workspace_tree_unreadable";

/** Node's own realpath walk (not the native one), which keeps a name's case as given, as `pinContainedDirectorySync`'s does. */
const realpathOf = promisify(realpathCallback);

export type FolderIdentity = { dev: number; ino: number };

/** A folder the walk holds, and how it looks at, lists, opens and removes the names in it. */
export type TreeFolder = {
  /** `name` in this folder as `lstat` sees it, without following it; rejects with ENOENT when it is not there. */
  lstat(name: string): Promise<Stats>;
  list(): Promise<string[]>;
  /** The folder `name`, which `seen` describes, held: null when it is gone; anything else in its place refuses. */
  open(name: string, seen: Stats): Promise<TreeFolder | null>;
  /** Removes `name`, which `seen` showed is not a folder, as itself. */
  unlink(name: string, seen: Stats): Promise<void>;
  /** Removes the folder `name`, emptied. */
  rmdir(name: string): Promise<void>;
  close(): Promise<void>;
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function sameEntry(left: FolderIdentity, right: FolderIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** `name` in `folder`, or null when it is not there. */
export async function look(folder: TreeFolder, name: string): Promise<Stats | null> {
  try {
    return await folder.lstat(name);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function lookAt(at: string): Promise<Stats | null> {
  try {
    return await lstat(at);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function unlinkEntry(at: string): Promise<void> {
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

async function rmdirEntry(at: string): Promise<void> {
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

/**
 * Opens the folder `name` listed in the folder open as `dirFd`, without following it: a link there refuses. A failure
 * of the open itself (EACCES on a folder another user owns) keeps its own errno, which the callers' messages read.
 */
async function openListed(dirFd: number, name: string) {
  try {
    return await openListedDirectoryAsync(dirFd, name, TREE_CHANGED, UNREADABLE);
  } catch (error) {
    const cause = (error as Error | undefined)?.cause;
    throw (error as Error | undefined)?.message === UNREADABLE && errorCode(cause) !== undefined ? cause : error;
  }
}

/** The folder open as `fd`; `close` releases it (a no-op for the pin itself, which its owner closes). */
export function heldFolder(fd: number, close: () => Promise<void> = () => Promise.resolve()): TreeFolder {
  return {
    lstat: (name) => lstat(descriptorPath(fd, name)),
    list: () => readdir(descriptorPath(fd)),
    open: async (name, seen) => {
      const opened = await openListed(fd, name);
      if (!opened) {
        // Nothing there means it went; a file in its place is a swap.
        if (await lookAt(descriptorPath(fd, name))) {
          throw new Error(TREE_CHANGED);
        }
        return null;
      }
      if (!sameEntry(opened.stats, seen)) {
        await opened.handle.close();
        throw new Error(TREE_CHANGED);
      }
      return heldFolder(opened.handle.fd, () => opened.handle.close());
    },
    unlink: (name) => unlinkEntry(descriptorPath(fd, name)),
    rmdir: (name) => rmdirEntry(descriptorPath(fd, name)),
    close,
  };
}

/** Refuses unless `dir` is still a real folder, the one `seen` describes, at the real path the walk built. */
async function recheckFolder(dir: string, seen: FolderIdentity): Promise<void> {
  const now = await lstat(dir);
  if (!now.isDirectory() || !sameEntry(now, seen) || !isSamePath(await realpathOf(dir), dir, { realpath: false })) {
    throw new Error(TREE_CHANGED);
  }
}

/** The pinned folder at its real path `real`, checked as every folder below it is. */
export async function checkedRoot(real: string): Promise<TreeFolder> {
  const seen = await lstat(real);
  await recheckFolder(real, seen);
  return checkedFolder(real, seen);
}

function checkedFolder(dir: string, seen: FolderIdentity): TreeFolder {
  const recheck = () => recheckFolder(dir, seen);
  const inside = (name: string) => path.join(dir, name);
  return {
    lstat: async (name) => {
      await recheck();
      return await lstat(inside(name));
    },
    list: async () => {
      await recheck();
      return await readdir(dir);
    },
    open: async (name, childSeen) => {
      await recheck();
      const now = await lookAt(inside(name));
      if (!now) {
        return null;
      }
      if (!now.isDirectory() || !sameEntry(now, childSeen)) {
        throw new Error(TREE_CHANGED);
      }
      await recheckFolder(inside(name), childSeen);
      return checkedFolder(inside(name), childSeen);
    },
    unlink: async (name, entrySeen) => {
      await recheck();
      try {
        await unlinkEntry(inside(name));
      } catch (error) {
        // Windows will not unlink a read-only file (a Git object, say). `fs.rm` cleared the flag and tried again, and so
        // does this, but only for a file no other name shares: the flag belongs to the inode.
        if (
          process.platform !== "win32" ||
          errorCode(error) !== "EPERM" ||
          !entrySeen.isFile() ||
          entrySeen.nlink !== 1
        ) {
          throw error;
        }
        await recheck();
        await chmod(inside(name), 0o666);
        await recheck();
        await unlinkEntry(inside(name));
      }
    },
    rmdir: async (name) => {
      await recheck();
      await rmdirEntry(inside(name));
    },
    close: () => Promise.resolve(),
  };
}
