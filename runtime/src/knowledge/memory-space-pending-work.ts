/**
 * What a Memory Space has waiting for its next sleep pass: the files in its
 * inbox, the files in its organize-once zones not yet in their manifest, and
 * the first-sleep cleanup marker.
 *
 * Every read is through fs/promises. The Engram scan (engram-memory-scan)
 * checks each sleep-enabled Memory Space once a minute, and the check used to
 * read its contracts, settings, inbox and zones synchronously, so every scan
 * held the gateway's event loop for the whole pass (#13). The path rules are
 * the synchronous readers' own: the same safe-path resolution
 * (`memory-space-safe-path.ts`), every entry `lstat`ed or typed without
 * following it, no link followed out of the Space, and the same refusal codes,
 * which `memory-space-provider.ts` classifies.
 *
 * Two things differ because the walk is no longer one synchronous stretch
 * that nothing else in the process can interleave with, and takes seconds on
 * a large inbox:
 *
 * - it takes the caller's AbortSignal and stops between entries, so a check
 *   its deadline gave up on does not keep reading under the next one;
 * - an entry listed and then gone (`ENOENT`: deleted or moved in the
 *   meantime, or `ENOTDIR`: the directory it was in is now a file) is
 *   skipped, since nothing is pending there. It used to throw its
 *   `*_unreadable` code, which nothing classifies, so a file a UI delete
 *   removed mid-walk tripped the global Engram fail-safe;
 * - a zone directory listed and then swapped for a link is refused before it
 *   is read (`memory-space-zone-pending.ts`), as an inbox entry is.
 */

import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import { isMissingPathError, resolveSafeExistingPathAsync } from "./memory-space-safe-path.js";
import { organizeOnceNewFiles } from "./memory-space-zone-pending.js";
import { writeContractRequiresEngramCleanup } from "./memory-system-scaffold.js";
import {
  isPendingInboxChild,
  memorySystemInboxPath,
  normalizeZonePath,
  readMemorySystemSleepContractAsync,
  readSettingsForSleepAsync,
  resolveZones,
  zoneForPath,
  type MemorySystemRow,
} from "./memory-systems.js";

export interface ZonePendingWork {
  /** Zone folder under memory/ (e.g. "user"). */
  zone: string;
  /** Files present in the zone but NOT yet in its `.organized.json` manifest,
   *  as memory-root-relative paths — what an organize-once pass would file. */
  newFiles: string[];
}

export interface PendingInboxEntry {
  /** Path-free direct child filename. */
  name: string;
  /** Exact physical file size captured by this pending-work scan. */
  sizeBytes: number;
}

export type PendingWorkOptions = {
  /** Stops the walk between entries; the walk then throws the signal's reason. */
  signal?: AbortSignal;
};

export interface PendingWork {
  inboxFiles: number;
  /** Direct file entries of any type in the resolved inbox, sorted by filename. */
  inboxEntries: PendingInboxEntry[];
  /** organize-once zones holding unmanifested (freshly-dropped) files. */
  organizeOnce: ZonePendingWork[];
  /** The exact first-sleep marker remains in WRITE.md. */
  cleanupDue: boolean;
  /** True when the engram agent has anything to do — the pre-spawn guard, so
   *  we never wake the sleep agent for a system with nothing pending. */
  hasWork: boolean;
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

/** The final-metadata check is the one rule that only a failing `lstat` can reach. */
export const __testing = {
  snapshotPendingInboxEntry,
};

function normaliseTargetRelativePath(value: string): string | null {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function targetPathIsExcluded(targetRelativePath: string, excludedRoots: readonly string[]): boolean {
  const target = normaliseTargetRelativePath(targetRelativePath);
  if (!target) {
    return false;
  }
  return excludedRoots.some((rootValue) => {
    const root = normaliseTargetRelativePath(rootValue);
    // path-comparison-allow: two already-normalised target-RELATIVE strings.
    return !!root && (target === root || target.startsWith(`${root}/`));
  });
}

function targetRelativeMemoryPath(systemRoot: string, memoryRoot: string, memoryRelativePath: string): string {
  const memoryRootRelative = relative(resolve(systemRoot), resolve(memoryRoot)).replaceAll("\\", "/");
  return memoryRootRelative && memoryRootRelative !== "."
    ? `${memoryRootRelative}/${memoryRelativePath}`
    : memoryRelativePath;
}

async function pendingInboxEntries(
  row: MemorySystemRow,
  excludedRoots: readonly string[],
  signal: AbortSignal | undefined,
): Promise<PendingInboxEntry[]> {
  const inbox = memorySystemInboxPath(row);
  const inboxRelative = relative(resolve(row.system_root), resolve(inbox)).replaceAll("\\", "/");
  if (targetPathIsExcluded(inboxRelative, excludedRoots)) {
    return [];
  }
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
  let entries: Dirent[];
  try {
    entries = await readdir(physicalInbox, { withFileTypes: true });
  } catch (error) {
    // Gone, or replaced by a file, since its check: nothing is pending there.
    if (isMissingPathError(error)) {
      return [];
    }
    throw new Error("engram_pending_inbox_unreadable", { cause: error });
  }
  // One entry at a time, in directory order, so the first unsafe entry is the
  // one reported, as it always was.
  const pending: PendingInboxEntry[] = [];
  for (const entry of entries.filter(isPendingInboxChild)) {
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
  return pending.toSorted((left, right) => left.name.localeCompare(right.name));
}

/**
 * Deterministic, agent-free answer to "does this memory system need a sleep
 * pass right now?". That means: the first-sleep cleanup marker, a non-empty
 * inbox (curated work), or an organize-once zone (e.g. `user/`) holding files
 * not yet in its `.organized.json` manifest (a fresh drop). Sharded and
 * untouched zones never count. The scheduler uses this both to trigger runs
 * and to skip spawning the agent when there is genuinely nothing to do.
 */
export async function memorySystemPendingWork(
  row: MemorySystemRow,
  excludedRoots: readonly string[] = [],
  options: PendingWorkOptions = {},
): Promise<PendingWork> {
  const { signal } = options;
  await readMemorySystemSleepContractAsync(row.system_root, "READ.md");
  const writeContract = await readMemorySystemSleepContractAsync(row.system_root, "WRITE.md");
  const cleanupDue = writeContractRequiresEngramCleanup(writeContract);
  const settings = await readSettingsForSleepAsync(row.system_root);
  const inbox = memorySystemInboxPath(row);
  const inboxEntries = await pendingInboxEntries(row, excludedRoots, signal);
  const inboxFiles = inboxEntries.length;
  const memRoot = dirname(inbox);
  const organizeOnce: ZonePendingWork[] = [];
  for (const z of resolveZones(settings)) {
    signal?.throwIfAborted();
    const policy = z.mount ? "untouched" : z.policy;
    if (policy !== "organize-once") {
      continue;
    }
    const zonePath = normalizeZonePath(z.path);
    if (!zonePath) {
      throw new Error("engram_pending_zone_path_invalid");
    }
    const targetZonePath = targetRelativeMemoryPath(row.system_root, memRoot, zonePath);
    if (targetPathIsExcluded(targetZonePath, excludedRoots)) {
      continue;
    }
    const newFiles = await organizeOnceNewFiles(
      row.system_root,
      memRoot,
      zonePath,
      (file) =>
        zoneForPath(settings, file)?.path === zonePath &&
        !targetPathIsExcluded(targetRelativeMemoryPath(row.system_root, memRoot, file), excludedRoots),
      signal,
    );
    if (newFiles.length > 0) {
      organizeOnce.push({ zone: zonePath, newFiles });
    }
  }
  return {
    inboxFiles,
    inboxEntries,
    organizeOnce,
    cleanupDue,
    hasWork: inboxFiles > 0 || organizeOnce.length > 0 || cleanupDue,
  };
}

/** Stable keys used to prove whether a sleep pass actually consumed work. */
export function pendingWorkSnapshot(pending: PendingWork): string[] {
  return [
    ...pending.inboxEntries.map((entry) => `inbox:${entry.name}`),
    ...pending.organizeOnce.flatMap((zone) => zone.newFiles.map((name) => `zone:${zone.zone}:${name}`)),
    ...(pending.cleanupDue ? [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY] : []),
  ].toSorted();
}
