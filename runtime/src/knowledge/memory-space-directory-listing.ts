/**
 * Listing a Memory Space directory a batch of entries at a time, for the
 * pending-work walk (`memory-space-zone-walk.ts`, `memory-space-inbox-pending.ts`)
 * and the registry's inbox count.
 *
 * `readdir` hands back every entry of a directory at once, so the walk then
 * handled them all in one synchronous stretch, and an agent pays only inodes
 * for a directory of any size. A review probe through the pending-work check
 * held the event loop 665 ms for an organize-once zone of 100,000 empty files
 * and 2,313 ms for 300,000 (about 7 us an entry), on every scan; building the
 * entries alone took 41 ms per 100,000, and hit the inbox too (#13). Here a
 * directory is read through `opendir`, `DIRECTORY_LISTING_BATCH` entries per
 * read: each read is one request on the libuv pool, so the event loop turns
 * between batches, whatever the directory holds. `opendir` hands entries over
 * in the order the file system keeps them; `readdir` sorted them by name.
 */

import type { Dir, Dirent } from "node:fs";
import { closeSync, opendirSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { openSafeExistingSync } from "./memory-space-safe-open.js";
import { isMissingPathError, resolveSafeExistingPath } from "./memory-space-safe-path.js";

/** Entries per read of a directory, and so the most the walk handles between two turns of the event loop. */
export const DIRECTORY_LISTING_BATCH = 256;

/**
 * The most entries one pending-work check reports from one inbox or one zone;
 * the walk stops there, and later checks report the rest as these are handled.
 * Every reported entry becomes a pending key, kept with the run that admits it
 * and listed in that run's context, and sorting them is one synchronous
 * stretch: before this limit 100,000 unfiled zone files gave 100,000 keys on
 * every scan, and sorting 100,000 inbox names took about 75 ms of the event
 * loop on the dev box, 5 ms at this limit. A run admitted this much work could
 * not finish it anyway. A check made for a run, at its launch and its
 * completion, reads on past the limit for the run's admitted entries
 * (`pendingEntryLimit`), because the completion check judges the run on them
 * (`verifiedEngramProgress`).
 */
export const PENDING_ENTRIES_MAX = 10_000;

/** Which pending entries one check reports from one inbox or one zone (`pendingEntryLimit`). */
export type PendingEntryLimit = {
  /**
   * Whether the check looks at the entry it has just met, named by `key`: every
   * entry until `PENDING_ENTRIES_MAX` are reported, then only an admitted one
   * not met before.
   */
  admits(key: string): boolean;
  /** One entry the check looked at was pending and is reported. */
  count(): void;
  /** Whether reading on could still report an entry. */
  readonly more: boolean;
};

/**
 * The report limit for one inbox or one zone, given the entries a run was
 * admitted for there. Up to `PENDING_ENTRIES_MAX` the check reports what it
 * meets, as the scan does; past it, it reads on only while an admitted entry
 * is still to be met, and reports only those. Without that, a listing stopped
 * at the limit is the first `PENDING_ENTRIES_MAX` entries in the order the file
 * system keeps them, and entries that arrive during a run move admitted,
 * unhandled ones out of it: a review probe with an inbox of 10,350, nothing
 * handled and 40 files arriving read as progress (#13). An admitted entry the
 * check does not meet is gone or, in a zone, no longer the zone's, so it is
 * handled, as a full listing would say; one it meets is judged by the same
 * rules as any other.
 */
export function pendingEntryLimit(admitted: Iterable<string> = []): PendingEntryLimit {
  const unmet = new Set(admitted);
  let reported = 0;
  return {
    admits(key) {
      const wasUnmet = unmet.delete(key);
      return reported < PENDING_ENTRIES_MAX || wasUnmet;
    },
    count() {
      reported += 1;
    },
    get more() {
      return reported < PENDING_ENTRIES_MAX || unmet.size > 0;
    },
  };
}

/**
 * The entries of the directory at `path`, read a batch at a time. A directory
 * gone, or replaced by a file, before it is opened lists nothing (nothing is
 * pending there, `memory-space-pending-work.ts`); any other failure, opening or
 * reading it, throws `unreadableCode` with the OS error as its cause. The
 * directory is closed when the caller stops, by finishing, breaking or throwing.
 */
export async function* listDirectoryEntries(path: string, unreadableCode: string): AsyncGenerator<Dirent> {
  let dir: Dir;
  try {
    dir = await opendir(path, { bufferSize: DIRECTORY_LISTING_BATCH });
  } catch (error) {
    if (isMissingPathError(error)) {
      return;
    }
    throw new Error(unreadableCode, { cause: error });
  }
  try {
    for (;;) {
      let entry: Dirent | null;
      try {
        entry = await dir.read();
      } catch (error) {
        throw new Error(unreadableCode, { cause: error });
      }
      if (entry === null) {
        return;
      }
      yield entry;
    }
  } finally {
    await dir.close();
  }
}

/** How many of the first `max` entries of the directory at `path` pass `include`, reading no further. */
function countDirectoryEntriesSync(path: string, include: (entry: Dirent) => boolean, max: number): number {
  const dir = opendirSync(path, { bufferSize: DIRECTORY_LISTING_BATCH });
  try {
    let count = 0;
    for (let read = 0; read < max; read += 1) {
      const entry = dir.readSync();
      if (entry === null) {
        break;
      }
      if (include(entry)) {
        count += 1;
      }
    }
    return count;
  } finally {
    dir.closeSync();
  }
}

/**
 * How many of the first `max` entries of `directory`, inside the Memory Space
 * at `boundaryRoot`, pass `include`, or null when it is not there: a
 * synchronous count for the registry, which stops reading after `max` entries,
 * so a directory of any size costs at most that many. The directory is opened
 * as the Space readers open a path (`memory-space-safe-open.ts`), so a link on
 * the way, or in its place, is refused with `unsafeCode`; any other failure
 * throws `unreadableCode` or what `opendirSync` and `readSync` throw.
 */
export function countSpaceDirectoryEntriesSync(
  boundaryRoot: string,
  directory: string,
  include: (entry: Dirent) => boolean,
  max: number,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): number | null {
  if (!descriptorWalkAvailable()) {
    const physical = resolveSafeExistingPath(
      boundaryRoot,
      directory,
      "directory",
      unsafeCode,
      unreadableCode,
      anchorRoot,
    );
    return physical === null ? null : countDirectoryEntriesSync(physical, include, max);
  }
  const opened = openSafeExistingSync(boundaryRoot, directory, "directory", unsafeCode, unreadableCode, anchorRoot);
  if (!opened) {
    return null;
  }
  try {
    return countDirectoryEntriesSync(descriptorPath(opened.fd), include, max);
  } finally {
    closeSync(opened.fd);
  }
}
