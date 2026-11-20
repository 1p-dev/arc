/**
 * A folder reached through a held descriptor (`pinned-tree-folders.ts`, "Held"): Linux with /proc, where the runtime
 * runs. Node has no `openat`, so an entry of the folder open as `fd` is reached as `/proc/self/fd/<fd>/<name>`, which
 * keeps naming that folder whatever is renamed or swapped above it.
 */

import { fstatSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, symlink, type FileHandle } from "node:fs/promises";
import { descriptorPath } from "../knowledge/memory-space-descriptor-walk.js";
import { DIRECTORY_OPEN_FLAGS } from "../knowledge/memory-space-open-step.js";
import {
  CREATE_FLAGS,
  errorCode,
  type FolderIdentity,
  lookAt,
  provenFile,
  READ_FLAGS,
  rmdirEntry,
  sameEntry,
  TREE_CHANGED,
  type TreeFolder,
  unlinkEntry,
} from "./pinned-tree-folders.js";

/** `name` in the folder open as `fd`, as bytes, so a name that is not valid UTF-8 is reached as it is. */
function entryAt(fd: number, name: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${descriptorPath(fd)}/`), name]);
}

/**
 * Opens the folder `name` in the folder open as `fd` without following it, and proves it is the folder `seen`
 * describes. Gone is null. A link or a file in its place refuses (with O_NOFOLLOW, O_DIRECTORY reports a link as
 * ENOTDIR or ELOOP). Any other failure keeps its errno, so EACCES still reads as permission denied.
 */
async function openHeldFolder(fd: number, name: Buffer, seen: FolderIdentity): Promise<TreeFolder | null> {
  let handle: FileHandle;
  try {
    handle = await open(entryAt(fd, name), DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return null;
    }
    if (code === "ENOTDIR" || code === "ELOOP") {
      if (code === "ENOTDIR" && !(await lookAt(entryAt(fd, name)))) {
        return null;
      }
      throw new Error(TREE_CHANGED, { cause: error });
    }
    throw error;
  }
  let stats: Stats;
  try {
    stats = await handle.stat();
  } catch (error) {
    await handle.close();
    throw error;
  }
  if (!stats.isDirectory() || !sameEntry(stats, seen)) {
    await handle.close();
    throw new Error(TREE_CHANGED);
  }
  return heldFolder(handle.fd, stats, () => handle.close());
}

/** The pinned folder open as `fd`, which its pin closes. */
export function heldRoot(fd: number): TreeFolder {
  return heldFolder(fd, fstatSync(fd), () => Promise.resolve());
}

function heldFolder(fd: number, self: FolderIdentity, close: () => Promise<void>): TreeFolder {
  return {
    lstat: (name) => lstat(entryAt(fd, name)),
    list: () => readdir(descriptorPath(fd), { encoding: "buffer" }),
    open: (name, seen) => openHeldFolder(fd, name, seen),
    openFile: async (name, seen) => {
      let handle: FileHandle;
      try {
        handle = await open(entryAt(fd, name), READ_FLAGS);
      } catch (error) {
        // A link in the file's place (ELOOP), or a socket or a device node (ENXIO), since the look.
        if (errorCode(error) === "ELOOP" || errorCode(error) === "ENXIO") {
          throw new Error(TREE_CHANGED, { cause: error });
        }
        throw error;
      }
      return await provenFile(handle, seen);
    },
    readlink: (name) => readlink(entryAt(fd, name), { encoding: "buffer" }),
    makeFolder: async (name, mode) => {
      await mkdir(entryAt(fd, name), mode);
      const made = await lstat(entryAt(fd, name));
      const folder = made.isDirectory() ? await openHeldFolder(fd, name, made) : null;
      if (!folder) {
        throw new Error(TREE_CHANGED);
      }
      return folder;
    },
    createFile: (name, mode) => open(entryAt(fd, name), CREATE_FLAGS, mode),
    symlink: (target, name) => symlink(target, entryAt(fd, name)),
    chmod: (mode) => chmod(descriptorPath(fd), mode),
    identity: () => self,
    unlink: (name) => unlinkEntry(entryAt(fd, name)),
    rmdir: (name) => rmdirEntry(entryAt(fd, name)),
    close,
  };
}
