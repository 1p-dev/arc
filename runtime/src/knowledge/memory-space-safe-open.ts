/**
 * Opening a path inside a Memory Space so that its check and its read are one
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
 * directory that was opened whatever is renamed afterwards. Elsewhere
 * (`descriptorWalkAvailable()` is false) there is no descriptor-relative open:
 * a file is read through its checked path, opened without following its last
 * segment and checked again once open, and a directory walk rechecks what it
 * reports (`memory-space-zone-pending.ts`).
 *
 * The answers are `resolveSafeExistingPath`'s: a link on the way throws the
 * caller's unsafe code; a path that is not there, or that runs through
 * something that is not a directory, is null; a final entry of the wrong kind
 * is unsafe; any other failure throws the unreadable code with the OS error as
 * its cause. What is there when each segment is opened decides, so a reader
 * whose path is removed or turned into a directory under it gets the answer a
 * check at that moment would give, never an unclassified read error.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, statSync, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  isMissingPathError,
  planWalk,
  resolveSafeExistingPath,
  resolveSafeExistingPathAsync,
  type SafePathKind,
} from "./memory-space-safe-path.js";

/** Never follow a link in the last segment, never wait on a FIFO. O_NOFOLLOW is undefined on Windows. */
const ENTRY_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
/** The boundary root may itself be reached through a link (a home-directory alias); it is followed, as `stat` does. */
const ROOT_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** The path through which the directory open as `fd` is listed, or its entry `name` is opened. */
export function descriptorPath(fd: number, name?: string): string {
  return name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`;
}

const log = createSubsystemLogger("memory-space-safe-open");

/** Logged once when a Linux process cannot open relative to a descriptor and falls back to checked paths. */
export const DESCRIPTOR_WALK_UNAVAILABLE_EVENT = "memory-space-descriptor-walk-unavailable";

let descriptorWalk: boolean | undefined;

/** True when this process can open relative to a descriptor: Linux with /proc mounted. Checked once. */
export function descriptorWalkAvailable(): boolean {
  descriptorWalk ??= probeDescriptorWalk();
  return descriptorWalk;
}

function probeDescriptorWalk(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync("/", constants.O_RDONLY);
    const opened = fstatSync(fd);
    const named = statSync(descriptorPath(fd));
    if (opened.dev === named.dev && opened.ino === named.ino) {
      return true;
    }
    log.warn(
      `evt=${DESCRIPTOR_WALK_UNAVAILABLE_EVENT} reason=identity_mismatch; Memory Space reads fall back to checked paths`,
    );
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
    log.warn(`evt=${DESCRIPTOR_WALK_UNAVAILABLE_EVENT} reason=${code}; Memory Space reads fall back to checked paths`);
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Force the checked-path fallback (false) or the descriptor walk (true); undefined probes again. */
export const __testing = {
  setDescriptorWalk(value: boolean | undefined): void {
    descriptorWalk = value;
  },
};

export type OpenedEntry = { handle: FileHandle; stats: Stats };
export type OpenedEntrySync = { fd: number; stats: Stats };

/** A failed open: O_NOFOLLOW met a link (refused), the path is not there (null), or it is unreadable. */
function openFailure(error: unknown, unsafeCode: string, unreadableCode: string): null {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
    throw new Error(unsafeCode);
  }
  if (isMissingPathError(error)) {
    return null;
  }
  throw new Error(unreadableCode, { cause: error });
}

function isKind(stats: Stats, expected: SafePathKind): boolean {
  return expected === "file" ? stats.isFile() : stats.isDirectory();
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

async function openPathAsync(
  path: string,
  flags: number,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    return openFailure(error, unsafeCode, unreadableCode);
  }
  return await statOpened(handle, unreadableCode);
}

function openPathSync(path: string, flags: number, unsafeCode: string, unreadableCode: string): OpenedEntrySync | null {
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    return openFailure(error, unsafeCode, unreadableCode);
  }
  return statOpenedSync(fd, unreadableCode);
}

/** Open `name` in the directory open as `parentFd`, without following it: null when it is not there. Linux only. */
export async function openEntryAsync(
  parentFd: number,
  name: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  return await openPathAsync(descriptorPath(parentFd, name), ENTRY_OPEN_FLAGS, unsafeCode, unreadableCode);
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
  let current = await openPathAsync(walk.lexicalRoot, ROOT_OPEN_FLAGS, unsafeCode, unreadableCode);
  try {
    for (const segment of walk.segments) {
      if (!current?.stats.isDirectory()) {
        return null;
      }
      const parent = current;
      current = null;
      try {
        current = await openEntryAsync(parent.handle.fd, segment, unsafeCode, unreadableCode);
      } finally {
        await parent.handle.close();
      }
    }
    if (!current) {
      return null;
    }
    if (!isKind(current.stats, expectedType)) {
      throw new Error(unsafeCode);
    }
    const opened = current;
    current = null;
    return opened;
  } finally {
    await current?.handle.close();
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
  let current = openPathSync(walk.lexicalRoot, ROOT_OPEN_FLAGS, unsafeCode, unreadableCode);
  try {
    for (const segment of walk.segments) {
      if (!current?.stats.isDirectory()) {
        return null;
      }
      const parent = current;
      current = null;
      try {
        current = openPathSync(descriptorPath(parent.fd, segment), ENTRY_OPEN_FLAGS, unsafeCode, unreadableCode);
      } finally {
        closeSync(parent.fd);
      }
    }
    if (!current) {
      return null;
    }
    if (!isKind(current.stats, expectedType)) {
      throw new Error(unsafeCode);
    }
    const opened = current;
    current = null;
    return opened;
  } finally {
    if (current) {
      closeSync(current.fd);
    }
  }
}

/**
 * Without a descriptor walk: the checked path, opened without following its
 * last segment, and the opened object checked again. A directory there now is
 * refused as the check would have refused it.
 */
async function openCheckedFileAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  const physical = await resolveSafeExistingPathAsync(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode);
  if (!physical) {
    return null;
  }
  let opened: OpenedEntry | null;
  try {
    opened = await openPathAsync(physical, ENTRY_OPEN_FLAGS, unsafeCode, unreadableCode);
  } catch (error) {
    throw refusedIfDirectory(error, unsafeCode);
  }
  if (opened && !opened.stats.isFile()) {
    await opened.handle.close();
    throw new Error(unsafeCode);
  }
  return opened;
}

function openCheckedFileSync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
): OpenedEntrySync | null {
  const physical = resolveSafeExistingPath(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode);
  if (!physical) {
    return null;
  }
  let opened: OpenedEntrySync | null;
  try {
    opened = openPathSync(physical, ENTRY_OPEN_FLAGS, unsafeCode, unreadableCode);
  } catch (error) {
    throw refusedIfDirectory(error, unsafeCode);
  }
  if (opened && !opened.stats.isFile()) {
    closeSync(opened.fd);
    throw new Error(unsafeCode);
  }
  return opened;
}

/** Windows refuses to open a directory as a file with EISDIR. */
function refusedIfDirectory(error: unknown, unsafeCode: string): unknown {
  const cause = (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause;
  return cause?.code === "EISDIR" ? new Error(unsafeCode) : error;
}

/** The text of the regular file at `candidatePath` inside `boundaryRoot`, or null when there is none. */
export async function readSafeExistingFileAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<string | null> {
  const opened = descriptorWalkAvailable()
    ? await openSafeExistingAsync(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode)
    : await openCheckedFileAsync(boundaryRoot, candidatePath, unsafeCode, unreadableCode);
  if (!opened) {
    return null;
  }
  try {
    return await opened.handle.readFile("utf8");
  } catch (error) {
    throw new Error(unreadableCode, { cause: error });
  } finally {
    await opened.handle.close();
  }
}

/** `readSafeExistingFileAsync` through the synchronous calls. */
export function readSafeExistingFile(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
): string | null {
  const opened = descriptorWalkAvailable()
    ? openSafeExistingSync(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode)
    : openCheckedFileSync(boundaryRoot, candidatePath, unsafeCode, unreadableCode);
  if (!opened) {
    return null;
  }
  try {
    return readFileSync(opened.fd, "utf8");
  } catch (error) {
    throw new Error(unreadableCode, { cause: error });
  } finally {
    closeSync(opened.fd);
  }
}
