import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { isSamePath, isWithin } from "../canon/paths.js";

/**
 * Descriptor-pinned file access for the workspace layer.
 *
 * A path that was checked is not the path that is used: between the two, a
 * folder can be swapped for a link. These helpers close that gap where the
 * platform allows. They open the file or folder first, ask the kernel where the
 * open descriptor really is (`/proc/self/fd` on Linux), refuse when that is
 * outside the root, and then act through the descriptor or through the pinned
 * folder, so a later swap of a name cannot change what is touched.
 *
 * Node has no `openat`, so on Linux a pinned folder is reached as
 * `/proc/self/fd/<fd>/<name>`. Elsewhere (macOS, Windows, a Linux without
 * `/proc`) the descriptor cannot be asked for its path: the open is checked
 * against `realpath` and the inode, and the final operation uses the real path.
 * That narrows the window to the gap between two calls but does not close it.
 */

const O_NOFOLLOW = fsSync.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsSync.constants.O_NONBLOCK ?? 0;
const O_DIRECTORY = fsSync.constants.O_DIRECTORY ?? 0;

/**
 * Whether `target` is `root` or under it. Both are already real paths (a
 * realpath or the kernel's answer for a descriptor), so the comparison stays
 * lexical: a second route through the filesystem is exactly what is refused.
 */
export function physicalPathIsWithin(root: string, target: string): boolean {
  return isWithin(root, target, { realpath: false });
}

/** The real path of an open descriptor, or undefined where the platform cannot say. */
export function descriptorRealPath(fd: number): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  try {
    return fsSync.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

const readAsync = promisify(fsSync.read);

/**
 * Read up to `length` bytes from `start` through an open descriptor, without
 * blocking the event loop. Positional, so concurrent readers of one descriptor
 * do not disturb each other.
 */
export async function readDescriptorRange(fd: number, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await readAsync(fd, buffer, filled, length - filled, start + filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/**
 * `readDescriptorRange` for a caller that is synchronous (a boot-once step, the
 * harness hand-over's held home): at most `length` bytes from `start`, so a
 * file that grew after it was measured is never read past what was measured.
 */
export function readDescriptorRangeSync(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const bytesRead = fsSync.readSync(fd, buffer, filled, length - filled, start + filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** sha256 of an open file, read in chunks so the file is never held whole. */
export async function hashDescriptor(fd: number, chunkBytes: number): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(chunkBytes);
  let position = 0;
  while (true) {
    const { bytesRead } = await readAsync(fd, chunk, 0, chunkBytes, position);
    if (bytesRead === 0) {
      return hash.digest("hex");
    }
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
}

function sameInode(left: fsSync.Stats, right: fsSync.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Where an open descriptor lives. The kernel's answer where there is one;
 * otherwise `realpath` of the name, accepted only when it still reaches the
 * same inode as the descriptor.
 */
function locateDescriptor(fd: number, stat: fsSync.Stats, abs: string): string {
  const real = descriptorRealPath(fd);
  if (real !== undefined) {
    return real;
  }
  const byName = fsSync.realpathSync(abs);
  if (!sameInode(fsSync.statSync(byName), stat)) {
    throw new Error("invalid_workspace_path");
  }
  return byName;
}

export type ContainedFile = { fd: number; stat: fsSync.Stats };

/**
 * Open a regular file for reading and prove, after the open, that the inode in
 * hand lives under `rootReal`. The caller reads through `fd` and closes it.
 *
 * - `noFollow` refuses a link as the last component; without it a link that
 *   resolves inside the root is read, as it always was.
 * - `rejectHardlinks` refuses a file another name shares: a hard link reads a
 *   file outside the root through a name inside it, and nothing about the name
 *   or its real path shows it. Only the link count does.
 *
 * The open never blocks on a named pipe: it is not a regular file and is refused.
 */
export function openContainedFileSync(
  rootReal: string,
  abs: string,
  options: { noFollow?: boolean; rejectHardlinks?: boolean } = {},
): ContainedFile {
  let fd: number;
  try {
    fd = fsSync.openSync(abs, fsSync.constants.O_RDONLY | O_NONBLOCK | (options.noFollow ? O_NOFOLLOW : 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error("workspace_file_symlink_not_allowed", { cause: error });
    }
    throw error;
  }
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("workspace_path_not_file");
    }
    if (options.rejectHardlinks && stat.nlink > 1) {
      throw new Error("invalid_workspace_path");
    }
    if (!physicalPathIsWithin(rootReal, locateDescriptor(fd, stat, abs))) {
      throw new Error("invalid_workspace_path");
    }
    return { fd, stat };
  } catch (error) {
    fsSync.closeSync(fd);
    throw error;
  }
}

/** Read a file no other name is shared with, or null for a link, a shared inode or a non-file. */
export async function readUnsharedFile(rootReal: string, abs: string): Promise<Buffer | null> {
  let held: ContainedFile;
  try {
    held = openContainedFileSync(rootReal, abs, { noFollow: true, rejectHardlinks: true });
  } catch {
    return null;
  }
  try {
    return await readDescriptorRange(held.fd, 0, held.stat.size);
  } finally {
    fsSync.closeSync(held.fd);
  }
}

export type PinnedDirectory = {
  /** Where the folder really is. */
  real: string;
  /** A path to the pinned folder itself, through the descriptor where there is one. */
  self: string;
  /** A path to `name` inside the pinned folder that a swap of any name above it cannot redirect. */
  entry(name: string): string;
  /** The held descriptor, where the folder is held through one (Linux with /proc); absent where it is reached by its real path. */
  fd?: number;
  close(): void;
};

let pinByRealPath = false;

/** Tests only: hold every folder by its real path, as off Linux, so a Linux runner exercises that fallback. */
export const __testing = {
  setPinByRealPath(value: boolean): void {
    pinByRealPath = value;
  },
};

/**
 * Hold a folder open and prove it lives under `rootReal`. Follows links to the
 * folder, as the operations that use it always did; what it refuses is a folder
 * whose real location is outside the root. `expected` also pins its identity,
 * and `expectedReal` the real path the caller checked.
 */
export function pinContainedDirectorySync(
  rootReal: string,
  dirAbs: string,
  expected?: { dev: number; ino: number },
  expectedReal?: string,
): PinnedDirectory {
  const refuseIfChanged = (stat: fsSync.Stats): void => {
    if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino)) {
      throw new Error("workspace_directory_changed");
    }
  };
  // Inside the root is not enough when the caller already decided something
  // about WHICH folder this is (a protection list was matched against it): a
  // folder swapped for a link to another folder inside the root must refuse too.
  const refuseIfMoved = (real: string): void => {
    if (
      !physicalPathIsWithin(rootReal, real) ||
      (expectedReal !== undefined && !isSamePath(expectedReal, real, { realpath: false }))
    ) {
      throw new Error("invalid_workspace_path");
    }
  };
  const byName = (): PinnedDirectory => {
    const real = fsSync.realpathSync(dirAbs);
    refuseIfMoved(real);
    refuseIfChanged(fsSync.statSync(real));
    return { real, self: real, entry: (name) => path.join(real, assertEntryName(name)), close: () => undefined };
  };
  if (process.platform !== "linux" || pinByRealPath) {
    return byName();
  }
  const fd = fsSync.openSync(dirAbs, fsSync.constants.O_RDONLY | O_DIRECTORY);
  const real = descriptorRealPath(fd);
  if (real === undefined) {
    fsSync.closeSync(fd);
    return byName();
  }
  try {
    refuseIfMoved(real);
    refuseIfChanged(fsSync.fstatSync(fd));
  } catch (error) {
    fsSync.closeSync(fd);
    throw error;
  }
  return {
    real,
    fd,
    self: `/proc/self/fd/${fd}`,
    entry: (name) => `/proc/self/fd/${fd}/${assertEntryName(name)}`,
    close: () => fsSync.closeSync(fd),
  };
}

/** `name` as one entry of a folder: not empty, not `.` or `..`, and no separator. */
export function assertEntryName(name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/") || (path.sep === "\\" && name.includes("\\"))) {
    throw new Error("invalid_workspace_path");
  }
  return name;
}
