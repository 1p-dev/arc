/**
 * The id a ranked row shows for a memory space's file: the file ref, the
 * space's ref with the path and lines after it (`<ref>/<path>#L<a>-<b>`),
 * which the read action and the MCP server's `memory_read` take back
 * (Frank, 2026-11-20). A file with a copy on this host keeps its local path
 * for an agent here, which opens it with the read tool; the operator's key
 * gets the file ref for every hit, since its harness reads no host path.
 */

import { formatMemorySpaceRef, parseMemorySpaceRef } from "../canon/memory-space-ref.js";
import type { Candidate } from "./context-search-candidates.js";
import type { SpaceRefsBySlug } from "./context-search-format.js";

/** A space ref with a file inside it, or null when the path cannot be written in a ref. */
export function fileRefOf(spaceRef: string, filePath: string, lines?: string): string | null {
  const parsed = parseMemorySpaceRef(spaceRef);
  if (!parsed.ok || parsed.form !== "ref") {
    return null;
  }
  const span = lines ? /^(\d+)(?:-(\d+))?$/.exec(lines) : null;
  const file = {
    path: filePath,
    ...(span ? { lines: { start: Number(span[1]), end: Number(span[2] ?? span[1]) } } : {}),
  };
  const formatted = formatMemorySpaceRef({ ...parsed.ref, file });
  return formatted.ok ? formatted.value : null;
}

/** The id to show for a candidate: its file ref where one applies, else its own id. */
export function shownCandidateId(
  candidate: Pick<Candidate, "id" | "foldOnly" | "foldSlug" | "refPath">,
  spaceRefs: SpaceRefsBySlug | undefined,
  everyHit: boolean,
): string {
  const ref = candidate.foldSlug ? spaceRefs?.get(candidate.foldSlug) : undefined;
  if (!ref || !candidate.refPath || (!everyHit && !candidate.foldOnly)) {
    return candidate.id;
  }
  return fileRefOf(ref, candidate.refPath.path, candidate.refPath.lines) ?? candidate.id;
}
