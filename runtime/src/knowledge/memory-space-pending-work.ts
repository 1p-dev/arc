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
 * - each directory is opened from its parent's open descriptor and listed
 *   through it where the platform allows (`memory-space-safe-open.ts`), so a
 *   link swapped in under the walk is never followed, at the inbox or in a
 *   zone (`memory-space-zone-walk.ts`); elsewhere what is reported is checked
 *   again from the Space root.
 */

import { dirname, relative, resolve } from "node:path";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import { pendingEntryLimit } from "./memory-space-directory-listing.js";
import { listPendingInboxEntries, type PendingInboxEntry } from "./memory-space-inbox-pending.js";
import { organizeOnceNewFiles } from "./memory-space-zone-pending.js";
import { walkZoneFiles } from "./memory-space-zone-walk.js";
import { writeContractRequiresEngramCleanup } from "./memory-system-scaffold.js";
import {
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
   *  as memory-root-relative paths: what an organize-once pass would file,
   *  at most `PENDING_ENTRIES_MAX` and then any admitted ones still there
   *  (`pendingEntryLimit`, `memory-space-directory-listing.ts`). */
  newFiles: string[];
}

export type { PendingInboxEntry } from "./memory-space-inbox-pending.js";

export type PendingWorkOptions = {
  /** Stops the walk between entries; the walk then throws the signal's reason. */
  signal?: AbortSignal;
  /**
   * The pending keys a run was admitted for (`pendingWorkSnapshot`), at its
   * launch and its completion: each one still pending is reported however
   * many other entries its inbox or zone holds (`pendingEntryLimit`).
   */
  admittedPendingKeys?: readonly string[];
};

export interface PendingWork {
  inboxFiles: number;
  /** Direct file entries of any type in the resolved inbox, sorted by filename; at most `PENDING_ENTRIES_MAX`, then any admitted ones still there. */
  inboxEntries: PendingInboxEntry[];
  /** organize-once zones holding unmanifested (freshly-dropped) files. */
  organizeOnce: ZonePendingWork[];
  /** The exact first-sleep marker remains in WRITE.md. */
  cleanupDue: boolean;
  cleanupHasContent?: boolean;
  /** True when the engram agent has anything to do — the pre-spawn guard, so
   *  we never wake the sleep agent for a system with nothing pending. */
  hasWork: boolean;
}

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

const INBOX_KEY_PREFIX = "inbox:";
const SCAFFOLD_ROOT = new Set(["README.md", "SUMMARY.md", "RECALL.md", "READ.md", "WRITE.md", "system", "held-back"]);
const CLEANUP_WALK_MAX_ENTRIES = 256;

function zoneKeyPrefix(zone: string): string {
  return `zone:${zone}:`;
}

/** The entries `pendingWorkSnapshot` named with `prefix` among a run's admitted keys. */
function admittedEntries(keys: readonly string[], prefix: string): string[] {
  return keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

async function pendingInboxEntries(
  row: MemorySystemRow,
  excludedRoots: readonly string[],
  admittedPendingKeys: readonly string[],
  signal: AbortSignal | undefined,
): Promise<PendingInboxEntry[]> {
  const inbox = memorySystemInboxPath(row);
  const inboxRelative = relative(resolve(row.system_root), resolve(inbox)).replaceAll("\\", "/");
  if (targetPathIsExcluded(inboxRelative, excludedRoots)) {
    return [];
  }
  const limit = pendingEntryLimit(admittedEntries(admittedPendingKeys, INBOX_KEY_PREFIX));
  const pending = await listPendingInboxEntries(row, inbox, limit, signal, admittedPendingKeys.length === 0);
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
  const { signal, admittedPendingKeys = [] } = options;
  await readMemorySystemSleepContractAsync(row.system_root, "READ.md", row.workspace_path);
  const writeContract = await readMemorySystemSleepContractAsync(row.system_root, "WRITE.md", row.workspace_path);
  const cleanupDue = writeContractRequiresEngramCleanup(writeContract);
  const settings = await readSettingsForSleepAsync(row.system_root, row.workspace_path);
  const inbox = memorySystemInboxPath(row);
  const inboxEntries = await pendingInboxEntries(row, excludedRoots, admittedPendingKeys, signal);
  const inboxFiles = inboxEntries.length;
  const memRoot = dirname(inbox);
  const resolvedZones = resolveZones(settings);
  const policyFingerprint = JSON.stringify({
    excluded: excludedRoots
      .map((rootValue) => normaliseTargetRelativePath(rootValue))
      .filter((value): value is string => value !== null)
      .toSorted(),
    zones: resolvedZones.map((zone) => ({
      path: normalizeZonePath(zone.path) ?? zone.path,
      policy: zone.mount ? "untouched" : zone.policy,
    })),
  });
  const organizeOnce: ZonePendingWork[] = [];
  for (const z of resolvedZones) {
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
      // Only paths inside this zone: a zone named `a:b` gives keys that start `zone:a:`.
      // path-comparison-allow: a filter on pending-key strings, not paths on disk. The zone
      // and every key are this module's one spelling (normalizeZonePath's zone, and the
      // walk's `${zone}/...` names that pendingWorkSnapshot keyed), and pendingEntryLimit
      // matches the keys byte for byte, so a resolving or case-folding helper does not apply.
      admittedEntries(admittedPendingKeys, zoneKeyPrefix(zonePath)).filter((file) => file.startsWith(`${zonePath}/`)),
      admittedPendingKeys.length === 0 ? policyFingerprint : undefined,
      row.workspace_path,
    );
    if (newFiles.length > 0) {
      organizeOnce.push({ zone: zonePath, newFiles });
    }
  }
  let cleanupHasContent = cleanupDue ? inboxFiles > 0 || organizeOnce.length > 0 : undefined;
  if (cleanupDue && !cleanupHasContent) {
    const inboxRel = relative(resolve(row.system_root), resolve(inbox)).replaceAll("\\", "/");
    let entriesSeen = 0;
    try {
      await walkZoneFiles(
        row.system_root,
        {
          zone: "cleanup",
          lexicalRoot: resolve(row.system_root),
          unsafeCode: "engram_pending_zone_unsafe:cleanup",
          unreadableCode: "engram_pending_zone_unreadable:cleanup",
        },
        (p) => {
          entriesSeen += 1;
          if (entriesSeen > CLEANUP_WALK_MAX_ENTRIES) {
            throw new Error("engram_pending_cleanup_walk_limit");
          }
          const rel = p.slice(8);
          return !SCAFFOLD_ROOT.has(rel) && rel !== inboxRel && !targetPathIsExcluded(rel, excludedRoots);
        },
        signal,
        () => {
          cleanupHasContent = true;
          return false;
        },
        row.workspace_path,
      );
    } catch {
      signal?.throwIfAborted();
      cleanupHasContent = true;
    }
  }
  return {
    inboxFiles,
    inboxEntries,
    organizeOnce,
    cleanupDue,
    ...(cleanupHasContent !== undefined ? { cleanupHasContent } : {}),
    hasWork: inboxFiles > 0 || organizeOnce.length > 0 || cleanupDue,
  };
}

/** Stable keys used to prove whether a sleep pass actually consumed work. */
export function pendingWorkSnapshot(pending: PendingWork): string[] {
  return [
    ...pending.inboxEntries.map((entry) => `${INBOX_KEY_PREFIX}${entry.name}`),
    ...pending.organizeOnce.flatMap((zone) => zone.newFiles.map((name) => `${zoneKeyPrefix(zone.zone)}${name}`)),
    ...(pending.cleanupDue ? [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY] : []),
  ].toSorted();
}
