/**
 * The inbox half of a Memory Space's pending work: the direct entries of its
 * inbox, each with the size this check saw.
 *
 * Where the platform allows it the inbox is opened through the descriptor walk
 * (`memory-space-safe-open.ts`) and listed through the directory that was
 * opened, and each entry's metadata is read in that directory without
 * following it, so a link swapped in for the inbox, or for a directory above
 * it, is never followed. Elsewhere each listed entry is checked again from the
 * Space root before it is reported. An entry listed and then gone is skipped
 * (`memory-space-pending-work.ts` says why).
 */

import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { openSafeExistingAsync } from "./memory-space-safe-open.js";
import { isMissingPathError, resolveSafeExistingPathAsync } from "./memory-space-safe-path.js";
import { isPendingInboxChild, type MemorySystemRow } from "./memory-systems.js";

export interface PendingInboxEntry {
  /** Path-free direct child filename. */
  name: string;
  /** Exact physical file size captured by this pending-work scan. */
  sizeBytes: number;
}

type PendingInboxEntryStat = {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  size: number;
};

/** The entry's final metadata, or null when it is gone by the time it is read. */
async function snapshotPendingInboxEntry(
  safeEntry: string,
  name: string,
  readStat: (path: string) => PendingInboxEntryStat | Promise<PendingInboxEntryStat> = lstat,
): Promise<PendingInboxEntry | null> {
  const unsafeCode = `engram_pending_inbox_entry_unsafe:${name}`;
  const unreadableCode = `engram_pending_inbox_entry_unreadable:${name}`;
  let stat: PendingInboxEntryStat;
  try {
    stat = await readStat(safeEntry);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw new Error(unreadableCode, { cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(unsafeCode);
  }
  if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
    throw new Error(unreadableCode);
  }
  return { name, sizeBytes: stat.size };
}

async function listInbox(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    // Gone, or replaced by a file, since its check: nothing is pending there.
    if (isMissingPathError(error)) {
      return [];
    }
    throw new Error("engram_pending_inbox_unreadable", { cause: error });
  }
}

/**
 * The inbox's entries through its open descriptor (`memory-space-safe-open.ts`):
 * listed through the directory that was opened, and each entry's metadata read
 * in that directory without following it, so a link swapped in for the inbox
 * or for a directory above it is never followed.
 */
async function inboxEntriesByDescriptor(
  row: MemorySystemRow,
  inbox: string,
  signal: AbortSignal | undefined,
): Promise<PendingInboxEntry[]> {
  const opened = await openSafeExistingAsync(
    row.system_root,
    inbox,
    "directory",
    "engram_pending_inbox_unsafe",
    "engram_pending_inbox_unreadable",
  );
  if (!opened) {
    return [];
  }
  try {
    const pending: PendingInboxEntry[] = [];
    for (const entry of (await listInbox(descriptorPath(opened.handle.fd))).filter(isPendingInboxChild)) {
      signal?.throwIfAborted();
      if (!entry.isFile()) {
        throw new Error(`engram_pending_inbox_entry_unsafe:${entry.name}`);
      }
      const snapshot = await snapshotPendingInboxEntry(descriptorPath(opened.handle.fd, entry.name), entry.name);
      if (snapshot) {
        pending.push(snapshot);
      }
    }
    return pending;
  } finally {
    await opened.handle.close();
  }
}

/** The inbox's entries by path, where there is no descriptor walk: each entry is checked again from the Space root. */
async function inboxEntriesByPath(
  row: MemorySystemRow,
  inbox: string,
  signal: AbortSignal | undefined,
): Promise<PendingInboxEntry[]> {
  const physicalInbox = await resolveSafeExistingPathAsync(
    row.system_root,
    inbox,
    "directory",
    "engram_pending_inbox_unsafe",
    "engram_pending_inbox_unreadable",
  );
  if (!physicalInbox) {
    return [];
  }
  const pending: PendingInboxEntry[] = [];
  for (const entry of (await listInbox(physicalInbox)).filter(isPendingInboxChild)) {
    signal?.throwIfAborted();
    if (!entry.isFile()) {
      throw new Error(`engram_pending_inbox_entry_unsafe:${entry.name}`);
    }
    const safeEntry = await resolveSafeExistingPathAsync(
      row.system_root,
      join(inbox, entry.name),
      "file",
      `engram_pending_inbox_entry_unsafe:${entry.name}`,
      `engram_pending_inbox_entry_unreadable:${entry.name}`,
    );
    // Null: listed, then gone before its check. Nothing is pending there.
    const snapshot = safeEntry ? await snapshotPendingInboxEntry(safeEntry, entry.name) : null;
    if (snapshot) {
      pending.push(snapshot);
    }
  }
  return pending;
}

/**
 * The pending entries of the inbox at `inbox`, one at a time in directory
 * order, so the first unsafe entry is the one reported, as it always was.
 */
export async function listPendingInboxEntries(
  row: MemorySystemRow,
  inbox: string,
  signal: AbortSignal | undefined,
): Promise<PendingInboxEntry[]> {
  return descriptorWalkAvailable()
    ? await inboxEntriesByDescriptor(row, inbox, signal)
    : await inboxEntriesByPath(row, inbox, signal);
}

/** The final-metadata check is the one rule that only a failing `lstat` can reach. */
export const __testing = {
  snapshotPendingInboxEntry,
};
