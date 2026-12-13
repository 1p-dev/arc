/**
 * Reading a file inside a Memory Space: its contracts, its settings, a zone's
 * manifest. The file is opened through the descriptor walk where the platform
 * has one (`memory-space-safe-open.ts`), and its answers are the walk's: null
 * when the file is not there, the caller's unsafe code for a link or the
 * wrong kind, and its unreadable code, with the cause, for anything else.
 *
 * A read holds at most `maxBytes` (`MEMORY_SPACE_READ_MAX_BYTES` unless the
 * caller says otherwise; `memory-space-bounded-read.ts`). A sparse file costs
 * its agent no disk (`truncate -s 1G`), and read whole, one such settings.json
 * held the event loop for over a second, took a gigabyte of memory and then
 * failed with an error nothing classified. A larger file is unreadable with an
 * EFBIG cause, which the provider classifies as a transient fault of that Space
 * (`memory-space-unreadable-fault.ts`).
 *
 * Without a descriptor walk (macOS, Windows, a Linux with no /proc) the file
 * is opened by its checked path, without following its last segment. That open
 * still follows a directory on the way that was swapped for a link after the
 * check: a review probe exchanging system/ with a link to an outside directory
 * in a loop read the outside settings.json in 1,538 of 16,267 reads. So the
 * read is kept only when the checked path, walked again after the open (once
 * the file is open for the asynchronous reads, once the read is done for the
 * synchronous ones), still names the object opened (same device and inode);
 * otherwise it is opened again, and after `CHECKED_READ_ATTEMPTS` the file is
 * unreadable, as one that keeps changing. That narrows the leak without
 * closing it, since the recheck resolves the path again too: the same probe
 * still read the outside file in 335 of 19,364 reads. Only the descriptor walk
 * closes it, and production runs on Linux.
 */

import { closeSync, lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { MEMORY_SPACE_READ_MAX_BYTES, readOpenedAsync, readOpenedSync } from "./memory-space-bounded-read.js";
import { descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { openFileAsync, openFileSync, type OpenedEntry, type OpenedEntrySync } from "./memory-space-open-step.js";
import {
  deleteCachedSafeFileText,
  getCachedSafeFileText,
  matchesFileStamp,
  MAX_CACHED_SAFE_FILE_BYTES,
  memorySpacePendingCacheCounters,
  setCachedSafeFileText,
} from "./memory-space-pending-cache.js";
import { openSafeExistingAsync, openSafeExistingSync } from "./memory-space-safe-open.js";
import { isMissingPathError, resolveSafeExistingPath, resolveSafeExistingPathAsync } from "./memory-space-safe-path.js";

/** How many times the checked-path fallback reads a file whose path named something else once the read was done. */
const CHECKED_READ_ATTEMPTS = 3;

function changedWhileRead(unreadableCode: string): Error {
  const cause = Object.assign(new Error(`changed under ${CHECKED_READ_ATTEMPTS} reads in a row`), {
    code: "ERR_MEMORY_SPACE_FILE_CHANGED",
  });
  return new Error(unreadableCode, { cause });
}

/** Windows refuses to open a directory as a file with EISDIR. */
function refusedIfDirectory(error: unknown, unsafeCode: string): unknown {
  const cause = (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause;
  return cause?.code === "EISDIR" ? new Error(unsafeCode) : error;
}

/** The checked path opened without following its last segment, or null; a directory or a socket there is refused. */
async function openCheckedFileAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<OpenedEntry | null> {
  const physical = await resolveSafeExistingPathAsync(
    boundaryRoot,
    candidatePath,
    "file",
    unsafeCode,
    unreadableCode,
    anchorRoot,
  );
  if (!physical) {
    return null;
  }
  let opened: OpenedEntry | "missing";
  try {
    opened = await openFileAsync(physical, unsafeCode, unreadableCode);
  } catch (error) {
    throw refusedIfDirectory(error, unsafeCode);
  }
  if (opened === "missing") {
    return null;
  }
  if (!opened.stats.isFile()) {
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
  anchorRoot?: string | null,
): OpenedEntrySync | null {
  const physical = resolveSafeExistingPath(
    boundaryRoot,
    candidatePath,
    "file",
    unsafeCode,
    unreadableCode,
    anchorRoot,
  );
  if (!physical) {
    return null;
  }
  let opened: OpenedEntrySync | "missing";
  try {
    opened = openFileSync(physical, unsafeCode, unreadableCode);
  } catch (error) {
    throw refusedIfDirectory(error, unsafeCode);
  }
  if (opened === "missing") {
    return null;
  }
  if (!opened.stats.isFile()) {
    closeSync(opened.fd);
    throw new Error(unsafeCode);
  }
  return opened;
}

function lstatFailure(error: unknown, unreadableCode: string): false {
  if (isMissingPathError(error)) {
    return false;
  }
  throw new Error(unreadableCode, { cause: error });
}

/** Whether the checked path, walked again, still names the object `read` describes. */
async function stillNamesAsync(
  boundaryRoot: string,
  candidatePath: string,
  read: Stats,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<boolean> {
  const physical = await resolveSafeExistingPathAsync(
    boundaryRoot,
    candidatePath,
    "file",
    unsafeCode,
    unreadableCode,
    anchorRoot,
  );
  if (!physical) {
    return false;
  }
  try {
    const now = await lstat(physical);
    return now.dev === read.dev && now.ino === read.ino;
  } catch (error) {
    return lstatFailure(error, unreadableCode);
  }
}

function stillNamesSync(
  boundaryRoot: string,
  candidatePath: string,
  read: Stats,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): boolean {
  const physical = resolveSafeExistingPath(
    boundaryRoot,
    candidatePath,
    "file",
    unsafeCode,
    unreadableCode,
    anchorRoot,
  );
  if (!physical) {
    return false;
  }
  try {
    const now = lstatSync(physical);
    return now.dev === read.dev && now.ino === read.ino;
  } catch (error) {
    return lstatFailure(error, unreadableCode);
  }
}

function readCheckedFileSync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  maxBytes: number,
  anchorRoot?: string | null,
): Buffer | null {
  for (let attempt = 1; ; attempt += 1) {
    const opened = openCheckedFileSync(boundaryRoot, candidatePath, unsafeCode, unreadableCode, anchorRoot);
    if (!opened) {
      return null;
    }
    const bytes = readOpenedSync(opened, unreadableCode, maxBytes);
    if (stillNamesSync(boundaryRoot, candidatePath, opened.stats, unsafeCode, unreadableCode, anchorRoot)) {
      return bytes;
    }
    if (attempt === CHECKED_READ_ATTEMPTS) {
      throw changedWhileRead(unreadableCode);
    }
  }
}

/**
 * The regular file at `candidatePath` inside `boundaryRoot`, opened the way the
 * reads here open it, or null when there is none; the caller closes it. For any
 * agent-writable tree, not only a Space: the workspace-file route serves a file
 * from this handle, and the PowerPoint preview copies a deck from it. Without
 * the descriptor walk the open is kept only when the checked path, walked again
 * once the file is open, still names the object opened (the file comment says
 * why), and it is tried up to `CHECKED_READ_ATTEMPTS` times.
 */
export async function openSafeExistingFileAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<OpenedEntry | null> {
  if (descriptorWalkAvailable()) {
    return openSafeExistingAsync(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode, anchorRoot);
  }
  for (let attempt = 1; ; attempt += 1) {
    const opened = await openCheckedFileAsync(boundaryRoot, candidatePath, unsafeCode, unreadableCode, anchorRoot);
    if (!opened) {
      return null;
    }
    let stillNamed: boolean;
    try {
      stillNamed = await stillNamesAsync(
        boundaryRoot,
        candidatePath,
        opened.stats,
        unsafeCode,
        unreadableCode,
        anchorRoot,
      );
    } catch (error) {
      await opened.handle.close();
      throw error;
    }
    if (stillNamed) {
      return opened;
    }
    await opened.handle.close();
    if (attempt === CHECKED_READ_ATTEMPTS) {
      throw changedWhileRead(unreadableCode);
    }
  }
}

/**
 * Hands the file `openSafeExistingFileAsync` opens to `consume`, and answers
 * what it returned, or null when there is no file there; the file is closed
 * afterwards.
 */
export async function withSafeExistingFileAsync<T>(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  consume: (opened: OpenedEntry) => Promise<T>,
  anchorRoot?: string | null,
): Promise<T | null> {
  const opened = await openSafeExistingFileAsync(boundaryRoot, candidatePath, unsafeCode, unreadableCode, anchorRoot);
  if (!opened) {
    return null;
  }
  try {
    return await consume(opened);
  } finally {
    // Closing a handle the consumer already closed is a no-op.
    await opened.handle.close();
  }
}

/**
 * The bytes of the regular file at `candidatePath` inside `boundaryRoot`, or
 * null when there is none. A workspace file the gateway renders for "Download
 * as PDF" is read this way.
 */
export async function readSafeExistingFileBytesAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  maxBytes = MEMORY_SPACE_READ_MAX_BYTES,
  anchorRoot?: string | null,
): Promise<Buffer | null> {
  return withSafeExistingFileAsync(
    boundaryRoot,
    candidatePath,
    unsafeCode,
    unreadableCode,
    (opened) => readOpenedAsync(opened, unreadableCode, maxBytes),
    anchorRoot,
  );
}

/** The text of the regular file at `candidatePath` inside `boundaryRoot`, or null when there is none. */
export async function readSafeExistingFileAsync(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  maxBytes = MEMORY_SPACE_READ_MAX_BYTES,
  anchorRoot?: string | null,
): Promise<string | null> {
  if (!descriptorWalkAvailable()) {
    const bytes = await readSafeExistingFileBytesAsync(
      boundaryRoot,
      candidatePath,
      unsafeCode,
      unreadableCode,
      maxBytes,
      anchorRoot,
    );
    return bytes?.toString("utf8") ?? null;
  }
  const cacheKey = `${resolve(boundaryRoot)}\0${resolve(candidatePath)}\0${anchorRoot ? resolve(anchorRoot) : ""}`;
  try {
    const result = await withSafeExistingFileAsync(
      boundaryRoot,
      candidatePath,
      unsafeCode,
      unreadableCode,
      async (opened) => {
        if (opened.stats.size <= maxBytes) {
          const cached = getCachedSafeFileText(cacheKey);
          if (cached && matchesFileStamp(cached, opened.stats)) {
            memorySpacePendingCacheCounters.safeFileCacheHits += 1;
            return cached.text;
          }
        }
        memorySpacePendingCacheCounters.safeFileReads += 1;
        const bytes = await readOpenedAsync(opened, unreadableCode, maxBytes);
        const text = bytes.toString("utf8");
        if (bytes.byteLength <= MAX_CACHED_SAFE_FILE_BYTES) {
          setCachedSafeFileText(cacheKey, opened.stats, Date.now(), text);
        } else {
          deleteCachedSafeFileText(cacheKey);
        }
        return text;
      },
      anchorRoot,
    );
    if (result === null) {
      deleteCachedSafeFileText(cacheKey);
    }
    return result;
  } catch (error) {
    deleteCachedSafeFileText(cacheKey);
    throw error;
  }
}

/** `readSafeExistingFileAsync` through the synchronous calls. */
export function readSafeExistingFile(
  boundaryRoot: string,
  candidatePath: string,
  unsafeCode: string,
  unreadableCode: string,
  maxBytes = MEMORY_SPACE_READ_MAX_BYTES,
  anchorRoot?: string | null,
): string | null {
  if (!descriptorWalkAvailable()) {
    return (
      readCheckedFileSync(boundaryRoot, candidatePath, unsafeCode, unreadableCode, maxBytes, anchorRoot)?.toString(
        "utf8",
      ) ?? null
    );
  }
  const opened = openSafeExistingSync(boundaryRoot, candidatePath, "file", unsafeCode, unreadableCode, anchorRoot);
  return opened ? readOpenedSync(opened, unreadableCode, maxBytes).toString("utf8") : null;
}
