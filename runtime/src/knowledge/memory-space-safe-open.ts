/**
 * Opening a path inside a Memory Space so that its check and its open are one
 * look at the file system.
 *
 * `memory-space-safe-path.ts` checks a path and hands back a path, and the
 * caller's read resolves that path again. In between, an agent with a shell in
 * its own Space can swap a checked directory for a link out of the Space, for
 * example with `renameat2(RENAME_EXCHANGE)` in a loop from another process. A
 * review probe that did that got file names from outside the Space out of the
 * pending-work walk in about 4% of walks: a recheck before each read only
 * narrows the window, and the walk has one at every level (#13).
 *
 * On Linux each segment is opened relative to its parent's open descriptor,
 * through `/proc/self/fd/<fd>/<name>`, with O_NOFOLLOW, so no link is followed
 * anywhere on the way and what is read is the object that was opened. A
 * directory is listed through its own descriptor path, which keeps naming the
 * directory that was opened whatever is renamed afterwards. Every directory
 * (each segment on the way, a directory target, a subdirectory a listing
 * named) is opened with O_DIRECTORY as well, so the kernel refuses anything
 * else with ENOTDIR before it would fail a socket with ENXIO or break a lease
 * on a file. O_DIRECTORY with O_NOFOLLOW reports a link as ENOTDIR, not ELOOP,
 * so that entry is then `lstat`ed in its parent, without opening it, to refuse
 * a link. Elsewhere (`descriptorWalkAvailable()` is false) the readers go by
 * checked path (`memory-space-safe-read.ts`) and a directory walk rechecks
 * what it reports (`memory-space-zone-walk.ts`).
 *
 * The answers are `resolveSafeExistingPath`'s: a link on the way throws the
 * caller's unsafe code; a path that is not there, or that runs through
 * something that is not a directory, is null; a final entry of the wrong kind
 * (a socket or a device node included, which cannot be opened as a file) is
 * unsafe; any other failure throws the unreadable code with the OS error as
 * its cause. What is there when each segment is opened decides, so a reader
 * whose path is removed or turned into a directory under it gets the answer a
 * check at that moment would give, never an unclassified read error.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { descriptorPath } from "./memory-space-descriptor-walk.js";
import { isMissingPathError, planWalk, type SafePathKind } from "./memory-space-safe-path.js";

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
/** O_NOFOLLOW and O_DIRECTORY are undefined on Windows, which never takes the descriptor walk. */
const DIRECTORY = constants.O_DIRECTORY ?? 0;
/** A file at the end of the walk: never follow a link in the last segment, never wait on a FIFO. */
const FILE_OPEN_FLAGS = constants.O_RDONLY | NO_FOLLOW | NON_BLOCK;
/** A directory, on the way or at the end: anything else is ENOTDIR before it is opened. */
const DIRECTORY_OPEN_FLAGS = FILE_OPEN_FLAGS | DIRECTORY;
/** The boundary root may itself be reached through a link (a home-directory alias); it is followed, as `stat` does. */
const ROOT_OPEN_FLAGS = constants.O_RDONLY | NON_BLOCK | DIRECTORY;

export type OpenedEntry = { handle: FileHandle; stats: Stats };
export type OpenedEntrySync = { fd: number; stats: Stats };
/** What one step of the walk found: the open entry, nothing there, or something that is not a directory. */
type Step<T> = T | "missing" | "not_directory";

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * A failed open of a file: a link (ELOOP), or a socket or a device node (ENXIO,
 * ENODEV), is refused, being what `lstat` would show as the wrong kind; gone is
 * missing; anything else is unreadable.
 */
function fileOpenFailure(error: unknown, unsafeCode: string, unreadableCode: string): "missing" {
  const code = errorCode(error);
  if (code === "ELOOP" || code === "ENXIO" || code === "ENODEV") {
    throw new Error(unsafeCode);
  }
  if (isMissingPathError(error)) {
    return "missing";
  }
  throw new Error(unreadableCode, { cause: error });
}

/** A failed open of a directory: ENOTDIR is something else (an entry is looked at first, `notDirectory`), ELOOP a link. */
function directoryOpenFailure(error: unknown, unsafeCode: string, unreadableCode: string): "missing" | "not_directory" {
  const code = errorCode(error);
  if (code === "ENOTDIR") {
    return "not_directory";
  }
  if (code === "ELOOP") {
    throw new Error(unsafeCode);
  }
  if (code === "ENOENT") {
    return "missing";
  }
  throw new Error(unreadableCode, { cause: error });
}

/** An entry O_DIRECTORY refused, as `lstat` sees it in its parent without opening it: a link is refused. */
function notDirectory(entry: Stats, unsafeCode: string): "not_directory" {
  if (entry.isSymbolicLink()) {
    throw new Error(unsafeCode);
  }
  return "not_directory";
}

function lstatFailure(error: unknown, unreadableCode: string): "missing" {
  if (isMissingPathError(error)) {
    return "missing";
  }
  throw new Error(unreadableCode, { cause: error });
}

async function notDirectoryAsync(
  path: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<"missing" | "not_directory"> {
  let entry: Stats;
  try {
    entry = await lstat(path);
  } catch (error) {
    return lstatFailure(error, unreadableCode);
  }
  return notDirectory(entry, unsafeCode);
}

function notDirectorySync(path: string, unsafeCode: string, unreadableCode: string): "missing" | "not_directory" {
  let entry: Stats;
  try {
    entry = lstatSync(path);
  } catch (error) {
    return lstatFailure(error, unreadableCode);
  }
  return notDirectory(entry, unsafeCode);
}

async function statOpened(handle: FileHandle, unreadableCode: string): Promise<OpenedEntry> {
  try {
    return { handle, stats: await handle.stat() };
  } catch (error) {
    await handle.close();
    throw new Error(unreadableCode, { cause: error });
  }
}

function statOpenedSync(fd: number, unreadableCode: string): OpenedEntrySync {
  try {
    return { fd, stats: fstatSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw new Error(unreadableCode, { cause: error });
  }
}

/** Open the regular file (or anything else) at `path` without following its last segment: missing when it is not there. */
export async function openFileAsync(
  path: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | "missing"> {
  let handle: FileHandle;
  try {
    handle = await open(path, FILE_OPEN_FLAGS);
  } catch (error) {
    return fileOpenFailure(error, unsafeCode, unreadableCode);
  }
  return await statOpened(handle, unreadableCode);
}

export function openFileSync(path: string, unsafeCode: string, unreadableCode: string): OpenedEntrySync | "missing" {
  let fd: number;
  try {
    fd = openSync(path, FILE_OPEN_FLAGS);
  } catch (error) {
    return fileOpenFailure(error, unsafeCode, unreadableCode);
  }
  return statOpenedSync(fd, unreadableCode);
}

/** Open the directory at `path`; `isEntry` when it is an entry of an opened directory, which may be a link. */
async function openDirectoryAsync(
  path: string,
  flags: number,
  isEntry: boolean,
  unsafeCode: string,
  unreadableCode: string,
): Promise<Step<OpenedEntry>> {
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    if (isEntry && errorCode(error) === "ENOTDIR") {
      return await notDirectoryAsync(path, unsafeCode, unreadableCode);
    }
    return directoryOpenFailure(error, unsafeCode, unreadableCode);
  }
  return await statOpened(handle, unreadableCode);
}

function openDirectorySync(
  path: string,
  flags: number,
  isEntry: boolean,
  unsafeCode: string,
  unreadableCode: string,
): Step<OpenedEntrySync> {
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if (isEntry && errorCode(error) === "ENOTDIR") {
      return notDirectorySync(path, unsafeCode, unreadableCode);
    }
    return directoryOpenFailure(error, unsafeCode, unreadableCode);
  }
  return statOpenedSync(fd, unreadableCode);
}

/**
 * Open the subdirectory `name` that a listing of the directory open as
 * `parentFd` named, without following it. A link in its place is refused, like
 * a link the listing showed; a file, a socket or nothing in its place is null,
 * since it was renamed under the walk and what is there now is read on the next
 * scan. Linux only.
 */
export async function openListedDirectoryAsync(
  parentFd: number,
  name: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  const opened = await openDirectoryAsync(
    descriptorPath(parentFd, name),
    DIRECTORY_OPEN_FLAGS,
    true,
    unsafeCode,
    unreadableCode,
  );
  return typeof opened === "string" ? null : opened;
}

/** The last step's answer: the entry of the expected kind, null when it is not there, or the unsafe code. */
function settleLast<T extends { stats: Stats }>(
  last: Step<T>,
  expectedType: SafePathKind,
  unsafeCode: string,
): T | null {
  if (last === "missing") {
    return null;
  }
  if (last === "not_directory") {
    throw new Error(unsafeCode);
  }
  const ofKind = expectedType === "file" ? last.stats.isFile() : last.stats.isDirectory();
  if (!ofKind) {
    throw new Error(unsafeCode);
  }
  return last;
}

/**
 * Open `candidatePath` inside `boundaryRoot` one segment at a time from the
 * root's descriptor, as the file comment describes. Linux only: callers check
 * `descriptorWalkAvailable()` first. The caller closes what is returned.
 */
export async function openSafeExistingAsync(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let current = await openDirectoryAsync(walk.lexicalRoot, ROOT_OPEN_FLAGS, false, unsafeCode, unreadableCode);
  try {
    for (const [index, segment] of walk.segments.entries()) {
      if (typeof current === "string") {
        // Not there, or under something that is not a directory.
        return null;
      }
      const parent = current;
      current = "missing";
      const path = descriptorPath(parent.handle.fd, segment);
      try {
        current =
          index === walk.segments.length - 1 && expectedType === "file"
            ? await openFileAsync(path, unsafeCode, unreadableCode)
            : await openDirectoryAsync(path, DIRECTORY_OPEN_FLAGS, true, unsafeCode, unreadableCode);
      } finally {
        await parent.handle.close();
      }
    }
    const opened = settleLast(current, expectedType, unsafeCode);
    current = "missing";
    return opened;
  } finally {
    if (typeof current !== "string") {
      await current.handle.close();
    }
  }
}

/** `openSafeExistingAsync` through the synchronous calls, for the synchronous readers. */
export function openSafeExistingSync(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
): OpenedEntrySync | null {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let current = openDirectorySync(walk.lexicalRoot, ROOT_OPEN_FLAGS, false, unsafeCode, unreadableCode);
  try {
    for (const [index, segment] of walk.segments.entries()) {
      if (typeof current === "string") {
        return null;
      }
      const parent = current;
      current = "missing";
      const path = descriptorPath(parent.fd, segment);
      try {
        current =
          index === walk.segments.length - 1 && expectedType === "file"
            ? openFileSync(path, unsafeCode, unreadableCode)
            : openDirectorySync(path, DIRECTORY_OPEN_FLAGS, true, unsafeCode, unreadableCode);
      } finally {
        closeSync(parent.fd);
      }
    }
    const opened = settleLast(current, expectedType, unsafeCode);
    current = "missing";
    return opened;
  } finally {
    if (typeof current !== "string") {
      closeSync(current.fd);
    }
  }
}
