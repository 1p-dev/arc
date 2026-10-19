/**
 * The organize-once half of a Memory Space's pending work: the files in one
 * zone that its `.organized.json` manifest does not list yet. Read through
 * fs/promises with the same refusals as before the scan went asynchronous,
 * stopping between entries when the caller's signal aborts, and skipping a
 * directory or manifest that is gone by the time it is read
 * (`memory-space-pending-work.ts` says why). The zone itself is walked by
 * `memory-space-zone-walk.ts`, and the manifest is opened through the same
 * descriptor walk (`memory-space-safe-read.ts`).
 */

import { join } from "node:path";
import { readSafeExistingFileAsync } from "./memory-space-safe-read.js";
import { listZoneFiles, zoneTarget } from "./memory-space-zone-walk.js";

/**
 * The most a zone's `.organized.json` may hold. It names every file its zone
 * has filed, so it grows with the zone, unlike the contracts and settings
 * (`MEMORY_SPACE_READ_MAX_BYTES`): 16 MiB is about 100,000 entries.
 */
export const ORGANIZED_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

/** Collect every string value anywhere in a parsed JSON value (recursively). */
function collectStringsDeep(v: unknown, out: Set<string>): void {
  if (typeof v === "string") {
    out.add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) {
      collectStringsDeep(x, out);
    }
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v)) {
      collectStringsDeep(x, out);
    }
  }
}

/** Read the set of already-handled paths from a zone's `.organized.json`
 *  manifest. Tolerant of shape — the engram agent isn't schema-pinned, so it
 *  may write `["user/x.md", ...]` or `[{ original, filed, ... }, ...]`. We
 *  treat any path string mentioned anywhere in the file as "handled", so a
 *  file's current (filed) path matching marks it settled. A missing manifest
 *  is empty; an existing invalid or unsafe manifest fails preflight. */
async function readOrganizedManifest(systemRoot: string, memRoot: string, zonePath: string): Promise<Set<string>> {
  const target = zoneTarget(memRoot, zonePath);
  const raw = await readSafeExistingFileAsync(
    systemRoot,
    join(target.lexicalRoot, ".organized.json"),
    `engram_pending_manifest_unsafe:${target.zone}`,
    `engram_pending_manifest_unreadable:${target.zone}`,
    ORGANIZED_MANIFEST_MAX_BYTES,
  );
  if (raw === null) {
    return new Set();
  }
  try {
    const set = new Set<string>();
    collectStringsDeep(JSON.parse(raw), set);
    return set;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`engram_pending_manifest_invalid:${target.zone}`, { cause: error });
    }
    throw new Error(`engram_pending_manifest_unreadable:${target.zone}`, { cause: error });
  }
}

/**
 * The files under a zone that its manifest does not list, as memory-root-relative
 * paths in directory order. `ownsPath` keeps out what belongs to a deeper zone
 * or a nested Memory Space; the manifest is read only when the zone holds files.
 */
export async function organizeOnceNewFiles(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
  ownsPath: (relativeToMemory: string) => boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  const present = await listZoneFiles(systemRoot, zoneTarget(memRoot, zonePath), ownsPath, signal);
  if (present.length === 0) {
    return [];
  }
  signal?.throwIfAborted();
  const manifest = await readOrganizedManifest(systemRoot, memRoot, zonePath);
  return present.filter((file) => !manifest.has(file));
}
