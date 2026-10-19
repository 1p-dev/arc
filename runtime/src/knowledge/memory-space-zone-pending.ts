/**
 * The organize-once half of a Memory Space's pending work: the files in one
 * zone that its `.organized.json` manifest does not list yet. Read through
 * fs/promises with the same refusals as before the scan went asynchronous,
 * stopping between entries when the caller's signal aborts, and skipping a
 * directory or manifest that is gone by the time it is read
 * (`memory-space-pending-work.ts` says why). The zone itself is walked by
 * `memory-space-zone-walk.ts`, and the manifest is read by
 * `memory-space-organized-manifest.ts`.
 */

import { PENDING_ENTRIES_MAX } from "./memory-space-directory-listing.js";
import { readOrganizedManifest } from "./memory-space-organized-manifest.js";
import { walkZoneFiles, zoneTarget } from "./memory-space-zone-walk.js";

/**
 * The files under a zone that its manifest does not list, as memory-root-relative
 * paths in directory order, at most `PENDING_ENTRIES_MAX` of them (the walk stops
 * there). `ownsPath`
 * keeps out what belongs to a deeper zone or a nested Memory Space; the
 * manifest is read once the walk finds a file, so an empty zone never reads it.
 */
export async function organizeOnceNewFiles(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
  ownsPath: (relativeToMemory: string) => boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  const target = zoneTarget(memRoot, zonePath);
  const newFiles: string[] = [];
  let manifest: Set<string> | undefined;
  await walkZoneFiles(systemRoot, target, ownsPath, signal, async (file) => {
    manifest ??= await readOrganizedManifest(systemRoot, target);
    if (!manifest.has(file)) {
      newFiles.push(file);
    }
    return newFiles.length < PENDING_ENTRIES_MAX;
  });
  return newFiles;
}
