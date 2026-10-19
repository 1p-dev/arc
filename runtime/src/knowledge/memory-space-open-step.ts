/**
 * One step of the Memory Space descriptor walk (`memory-space-safe-open.ts`):
 * opening one path, a file or a directory, and answering for it as a check at
 * that moment would. A file is opened without following its last segment and
 * without waiting on a FIFO, and a link, socket or device node in its place is
 * refused; a directory is opened as a directory, so the kernel refuses anything
 * else with ENOTDIR before a socket's ENXIO or a lease break, and an entry it
 * refused that way is `lstat`ed in its parent, without opening it, to refuse a
 * link (O_DIRECTORY with O_NOFOLLOW reports a link as ENOTDIR, not ELOOP).
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isMissingPathError } from "./memory-space-safe-path.js";

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
/** O_NOFOLLOW and O_DIRECTORY are undefined on Windows, which never takes the descriptor walk. */
const DIRECTORY = constants.O_DIRECTORY ?? 0;
/** A file at the end of the walk: never follow a link in the last segment, never wait on a FIFO. */
const FILE_OPEN_FLAGS = constants.O_RDONLY | NO_FOLLOW | NON_BLOCK;
/** A directory, on the way or at the end: anything else is ENOTDIR before it is opened. */
export const DIRECTORY_OPEN_FLAGS = FILE_OPEN_FLAGS | DIRECTORY;
/** The boundary root's parent may be reached through links (a home-directory alias); they are followed, as `stat` does. */
export const ROOT_PARENT_OPEN_FLAGS = constants.O_RDONLY | NON_BLOCK | DIRECTORY;

export type OpenedEntry = { handle: FileHandle; stats: Stats };
export type OpenedEntrySync = { fd: number; stats: Stats };
/** What one step of the walk found: the open entry, nothing there, or something that is not a directory. */
export type Step<T> = T | "missing" | "not_directory";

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
export async function openDirectoryAsync(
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

export function openDirectorySync(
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
