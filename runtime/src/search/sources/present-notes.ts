/**
 * Memory Space hits whose note is still there. Fold keeps a note's entry until
 * it next indexes the folder, so a note moved or deleted since comes back from
 * a search under a path nothing can open. Where the space's folder is on this
 * host, a hit whose file is gone from it is left out.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { UnifiedResult } from "../context-search-shared.js";

const log = createSubsystemLogger("context-search");

/** True only when the system says nothing is there: any other failure says nothing about the file. */
async function isAbsent(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** The places the read action looks for the hit's file, or none when the hit names no file in the folder. */
function placesOf(hit: UnifiedResult, root: string): string[] {
  // A commit names a file as it was then, which need not be there now.
  if (!hit.filePath || path.isAbsolute(hit.filePath) || hit.rank?.origin === "git") {
    return [];
  }
  return [path.join(root, hit.filePath), path.join(path.dirname(root), hit.filePath)].filter(
    (file) => relativeWithin(root, file, { realpath: false }) !== null,
  );
}

/** `hits` without those whose file is gone from `root`. A root that is not on this host judges nothing. */
export async function withoutMissingNotes(
  hits: UnifiedResult[],
  root: string | undefined,
  sourceId: string,
): Promise<UnifiedResult[]> {
  if (!root || hits.length === 0 || (await isAbsent(root))) {
    return hits;
  }
  const missing = await Promise.all(
    hits.map(async (hit) => {
      const places = placesOf(hit, root);
      return places.length > 0 && (await Promise.all(places.map(isAbsent))).every(Boolean);
    }),
  );
  const kept = hits.filter((_hit, index) => !missing[index]);
  if (kept.length < hits.length) {
    log.info("search left out notes that are no longer there", {
      evt: "search-missing-notes",
      source: sourceId,
      missing: hits.length - kept.length,
    });
  }
  return kept;
}
