/**
 * Safe, link-refusing filesystem operations inside flow folders (`build-patch.ts`,
 * `build-inputs.ts`). A flow folder lives in a workspace that an agent can edit,
 * so reads, writes, directory listings, copies and removals go through held
 * folders (#151) without following symbolic links or writing through hard links.
 * The flow folder is proven inside the workspace when a workspace record exists
 * (`resolveWorkspaceRoot`); without one it is held against its own root.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import { decodeUtf8ForEdit } from "../../infra/utf8-text-edit.js";
import { copyPinnedTree } from "../../workspaces/pinned-copy.js";
import {
  assertEntryName,
  descriptorRealPath,
  openContainedFileSync,
  physicalPathIsWithin,
  readDescriptorRangeSync,
  type PinnedDirectory,
} from "../../workspaces/pinned-fs.js";
import { removePinnedTree, withPinnedFolder } from "../../workspaces/pinned-tree.js";
import { flowSourceRoot } from "../builds/artifacts.js";

/** `<flowsDir>/<name>`, with the workspace the flows folder must be inside, when there is a record of one. */
export type FlowFolder = { workspaceRoot: string | undefined; flowsDir: string; name: string };

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;
const CREATE_TEMP_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function containedRelativeSegments(rootDir: string, rootReal: string, targetPath: string): string[] {
  const rel =
    relativeWithin(rootDir, targetPath, { realpath: false }) ??
    relativeWithin(rootReal, targetPath, { realpath: false });
  if (rel === null) {
    throw new Error("invalid_workspace_path");
  }
  return rel ? rel.split(sep).filter(Boolean) : [];
}

function makePinnedDir(real: string, fd?: number): PinnedDirectory {
  if (fd !== undefined) {
    const self = `/proc/self/fd/${fd}`;
    return {
      real,
      self,
      fd,
      entry: (name: string) => `${self}/${assertEntryName(name)}`,
      close: () => closeSync(fd),
    };
  }
  return {
    real,
    self: real,
    entry: (name: string) => join(real, assertEntryName(name)),
    close: () => undefined,
  };
}

/**
 * Open `dirPath` inside `rootDir` walking one segment at a time without
 * following symlinks (`O_DIRECTORY | O_NOFOLLOW` on Linux, `lstat` + realpath
 * containment elsewhere). When `createDirs` is true, missing directories below
 * `rootDir` are created one segment at a time.
 */
function openContainedFlowDirSync(
  rootDir: string,
  dirPath: string,
  options: { createDirs?: boolean } = {},
): { rootReal: string; pin: PinnedDirectory } {
  const rootReal = realpathSync(rootDir);
  const segments = containedRelativeSegments(rootDir, rootReal, dirPath);

  if (process.platform === "linux") {
    let currentFd = openSync(rootReal, constants.O_RDONLY | O_DIRECTORY);
    let currentReal = descriptorRealPath(currentFd);
    if (currentReal === undefined) {
      closeSync(currentFd);
    } else {
      try {
        for (const rawSegment of segments) {
          const segment = assertEntryName(rawSegment);
          const childPath = `/proc/self/fd/${currentFd}/${segment}`;
          if (options.createDirs) {
            try {
              mkdirSync(childPath);
            } catch (error) {
              if (errorCode(error) !== "EEXIST") {
                throw error;
              }
            }
          }
          let nextFd: number;
          try {
            nextFd = openSync(childPath, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
          } catch (error) {
            const code = errorCode(error);
            if (code === "ELOOP") {
              throw new Error("workspace_file_symlink_not_allowed", { cause: error });
            }
            if (code === "ENOTDIR") {
              try {
                if (lstatSync(childPath).isSymbolicLink()) {
                  throw new Error("workspace_file_symlink_not_allowed", { cause: error });
                }
              } catch (statError) {
                if ((statError as Error | undefined)?.message === "workspace_file_symlink_not_allowed") {
                  throw statError;
                }
              }
            }
            throw error;
          }
          const nextReal = descriptorRealPath(nextFd);
          if (nextReal === undefined || !physicalPathIsWithin(rootReal, nextReal)) {
            closeSync(nextFd);
            throw new Error("invalid_workspace_path");
          }
          closeSync(currentFd);
          currentFd = nextFd;
          currentReal = nextReal;
        }
        const pin = makePinnedDir(currentReal, currentFd);
        currentFd = -1;
        return { rootReal, pin };
      } finally {
        if (currentFd >= 0) {
          closeSync(currentFd);
        }
      }
    }
  }

  let current = rootReal;
  for (const rawSegment of segments) {
    const segment = assertEntryName(rawSegment);
    current = join(current, segment);
    if (options.createDirs) {
      try {
        mkdirSync(current);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          throw error;
        }
      }
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error("workspace_file_symlink_not_allowed");
    }
    if (!stat.isDirectory()) {
      const err = new Error(`ENOTDIR: not a directory, scandir '${current}'`) as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      throw err;
    }
    const real = realpathSync(current);
    if (!physicalPathIsWithin(rootReal, real)) {
      throw new Error("invalid_workspace_path");
    }
    current = real;
  }
  return { rootReal, pin: makePinnedDir(current) };
}

/** Whether `entryPath` exists inside `rootDir` without following symlinks on its parent chain or itself. */
export function flowEntryExistsSync(rootDir: string, entryPath: string): boolean {
  let opened: { rootReal: string; pin: PinnedDirectory };
  try {
    opened = openContainedFlowDirSync(rootDir, dirname(entryPath));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  try {
    lstatSync(opened.pin.entry(basename(entryPath)));
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  } finally {
    opened.pin.close();
  }
}

/** Read a flow file as text to look at. One about to be changed and written back is `readContainedFlowFileForEditSync`. */
export function readContainedFlowFileSync(rootDir: string, filePath: string): string | null {
  return readContainedFlowFileBytesSync(rootDir, filePath)?.toString("utf8") ?? null;
}

/**
 * Read a flow file that is about to be changed in part and written back: one
 * that is not UTF-8 throws `FileNotUtf8Error`, since writing it back would
 * replace its bytes. Named by its flow's folder, never by a host path.
 */
export function readContainedFlowFileForEditSync(rootDir: string, filePath: string): string | null {
  const bytes = readContainedFlowFileBytesSync(rootDir, filePath);
  return bytes && decodeUtf8ForEdit(bytes, `${basename(dirname(filePath))}/${basename(filePath)}`);
}

/**
 * Read a regular file inside `rootDir` without following symlinks on any
 * parent segment or the file itself, and refusing hard links (`nlink > 1`).
 * Returns `null` when the file or an ancestor directory does not exist.
 */
function readContainedFlowFileBytesSync(rootDir: string, filePath: string): Buffer | null {
  let openedDir: { rootReal: string; pin: PinnedDirectory };
  try {
    openedDir = openContainedFlowDirSync(rootDir, dirname(filePath));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  try {
    let held;
    try {
      held = openContainedFileSync(openedDir.rootReal, openedDir.pin.entry(basename(filePath)), {
        noFollow: true,
        rejectHardlinks: true,
      });
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
    try {
      return readDescriptorRangeSync(held.fd, 0, held.stat.size);
    } finally {
      closeSync(held.fd);
    }
  } finally {
    openedDir.pin.close();
  }
}

/**
 * List entry names in `dirPath` inside `rootDir` without following symlinks on
 * any segment below `rootDir`. Returns `null` when `dirPath` does not exist.
 */
export function listContainedFlowDirSync(rootDir: string, dirPath: string): string[] | null {
  let openedDir: { rootReal: string; pin: PinnedDirectory };
  try {
    openedDir = openContainedFlowDirSync(rootDir, dirPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
  try {
    return readdirSync(openedDir.pin.self);
  } finally {
    openedDir.pin.close();
  }
}

/**
 * Atomically write a UTF-8 file inside `rootDir` through a pinned, link-free
 * parent directory. Refuses to follow or overwrite a symlink or hard-linked
 * target file.
 */
export function writeContainedFlowFileAtomicSync(
  rootDir: string,
  filePath: string,
  content: string,
  options: { createDirs?: boolean } = {},
): void {
  const { pin } = openContainedFlowDirSync(rootDir, dirname(filePath), {
    createDirs: options.createDirs,
  });
  const fileName = assertEntryName(basename(filePath));
  const targetEntry = pin.entry(fileName);
  const tempName = `.${fileName}.${process.pid}.${randomUUID()}.tmp`;
  const tempEntry = pin.entry(tempName);
  let fd: number | null = null;
  let tempCreated = false;
  try {
    try {
      const existing = lstatSync(targetEntry);
      if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1) {
        throw new Error("workspace_file_symlink_not_allowed");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    }
    fd = openSync(tempEntry, CREATE_TEMP_FLAGS);
    tempCreated = true;
    const bytes = Buffer.from(content, "utf8");
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
    closeSync(fd);
    fd = null;
    renameSync(tempEntry, targetEntry);
    tempCreated = false;
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
    if (tempCreated) {
      try {
        unlinkSync(tempEntry);
      } catch {
        // Already renamed or removed.
      }
    }
    pin.close();
  }
}

/** Remove a file inside `rootDir` through its pinned, link-free parent folder (no-op if missing). */
export function unlinkContainedFlowFileSync(rootDir: string, filePath: string): void {
  let openedDir: { rootReal: string; pin: PinnedDirectory };
  try {
    openedDir = openContainedFlowDirSync(rootDir, dirname(filePath));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return;
    }
    throw error;
  }
  try {
    unlinkSync(openedDir.pin.entry(basename(filePath)));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  } finally {
    openedDir.pin.close();
  }
}

/**
 * Copies the folder `from` (followed to its real path) to `<flowsDir>/<name>`, which must not exist. The source is
 * pinned against the root it must be inside (the build store for an accepted snapshot, else the workspace, else the
 * flows folder), so a source folder swapped for a link to somewhere else since it was named is refused.
 */
export async function copyIntoNewFlowFolder(from: string, to: FlowFolder): Promise<void> {
  const within = flowSourceRoot(from, to.workspaceRoot) ?? to.flowsDir;
  const source = realpathSync(from);
  await withPinnedFolder(
    dirname(source),
    (held) =>
      withPinnedFolder(
        to.flowsDir,
        (flows) =>
          copyPinnedTree(
            { pin: held, name: basename(source) },
            { pin: flows, segments: [to.name] },
            { folderOnly: true },
          ),
        to.workspaceRoot ?? to.flowsDir,
      ),
    within,
  );
}

/** Removes `<flowsDir>/<name>` and everything in it, when it is there. */
export async function removeFlowFolder(folder: FlowFolder): Promise<void> {
  await withPinnedFolder(
    folder.flowsDir,
    (flows) => removePinnedTree(flows, [folder.name], { missingOk: true }),
    folder.workspaceRoot ?? folder.flowsDir,
  );
}
