/**
 * A folder reached by its real path (`pinned-tree-folders.ts`, "Checked"), where the pin holds no descriptor: macOS,
 * Windows, a Linux without /proc. Before each call that touches an entry, the folder is re-checked: a real folder by
 * `lstat`, the same device and inode as first seen, and `realpath` still the path the walk built. That narrows the
 * window to the gap between a check and the call after it; it does not close it, the limit the 4.0.28 containment
 * work states for every workspace operation off Linux.
 *
 * Paths are bytes, built from the native `realpath` of the pinned folder and the names listed below it, so a re-check
 * compares like with like (on macOS the native realpath answers a name's case as stored) and a name that is not valid
 * UTF-8 stays as it is.
 */

import { chmod, lstat, mkdir, open, readdir, readlink, realpath, symlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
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

const SEPARATOR = Buffer.from(path.sep);

/** Refuses unless `dir` is still a real folder, the one `seen` describes, at the real path the walk built. */
async function recheckFolder(dir: Buffer, seen: FolderIdentity): Promise<void> {
  const now = await lstat(dir);
  if (!now.isDirectory() || !sameEntry(now, seen) || !(await realpath(dir, { encoding: "buffer" })).equals(dir)) {
    throw new Error(TREE_CHANGED);
  }
}

/** The pinned folder at its real path `real`, checked as every folder below it is. */
export async function checkedRoot(real: string): Promise<TreeFolder> {
  const seen = await lstat(real);
  const dir = await realpath(Buffer.from(real), { encoding: "buffer" });
  await recheckFolder(dir, seen);
  return checkedFolder(dir, seen);
}

function checkedFolder(dir: Buffer, self: FolderIdentity): TreeFolder {
  const recheck = () => recheckFolder(dir, self);
  const inside = (name: Buffer) => Buffer.concat([dir, SEPARATOR, name]);
  return {
    lstat: async (name) => {
      await recheck();
      return await lstat(inside(name));
    },
    list: async () => {
      await recheck();
      return await readdir(dir, { encoding: "buffer" });
    },
    open: async (name, seen) => {
      await recheck();
      const now = await lookAt(inside(name));
      if (!now) {
        return null;
      }
      if (!now.isDirectory() || !sameEntry(now, seen)) {
        throw new Error(TREE_CHANGED);
      }
      await recheckFolder(inside(name), seen);
      return checkedFolder(inside(name), seen);
    },
    openFile: async (name, seen) => {
      await recheck();
      let handle: FileHandle;
      try {
        handle = await open(inside(name), READ_FLAGS);
      } catch (error) {
        if (errorCode(error) === "ELOOP" || errorCode(error) === "ENXIO") {
          throw new Error(TREE_CHANGED, { cause: error });
        }
        throw error;
      }
      // Where O_NOFOLLOW is missing (Windows) the open may have followed a link swapped in: its inode is not the one seen.
      const opened = await provenFile(handle, seen);
      await recheck().catch(async (error: unknown) => {
        await handle.close();
        throw error;
      });
      return opened;
    },
    readlink: async (name) => {
      await recheck();
      return await readlink(inside(name), { encoding: "buffer" });
    },
    makeFolder: async (name, mode) => {
      await recheck();
      await mkdir(inside(name), mode);
      const made = await lstat(inside(name));
      if (!made.isDirectory()) {
        throw new Error(TREE_CHANGED);
      }
      await recheckFolder(inside(name), made);
      return checkedFolder(inside(name), made);
    },
    createFile: async (name, mode) => {
      await recheck();
      const handle = await open(inside(name), CREATE_FLAGS, mode);
      // A folder above swapped in the gap may have put this (empty) file elsewhere: nothing is written to it then.
      await recheck().catch(async (error: unknown) => {
        await handle.close();
        throw error;
      });
      return handle;
    },
    symlink: async (target, name) => {
      await recheck();
      await symlink(target, inside(name));
      // As with a file made: a folder above swapped in the gap may have put the link elsewhere, and the copy stops.
      await recheck();
    },
    chmod: async (mode) => {
      await recheck();
      await chmod(dir, mode);
    },
    identity: () => self,
    unlink: async (name, seen) => {
      await recheck();
      try {
        await unlinkEntry(inside(name));
      } catch (error) {
        // Windows will not unlink a read-only file (a Git object, say). `fs.rm` cleared the flag and tried again, and so
        // does this, but only for a file no other name shares: the flag belongs to the inode.
        if (process.platform !== "win32" || errorCode(error) !== "EPERM" || !seen.isFile() || seen.nlink !== 1) {
          throw error;
        }
        await recheck();
        // `chmod` follows a link, so the name must still be the file first seen.
        const now = await lstat(inside(name));
        if (!now.isFile() || !sameEntry(now, seen)) {
          throw new Error(TREE_CHANGED, { cause: error });
        }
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
