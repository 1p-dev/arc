/**
 * Merging the whole catalogue into a search's candidates, pure
 * (catalogue.runtime.ts fetches it). The strands' own skill and tool hits give
 * way to the catalogue's rows for the same names, keeping only the flag that
 * says the caller named them (`exact`), which the strands alone can set; a
 * skill or tool the strands found and the catalogue does not list (a jailed
 * agent's workspace skill, say) stays as found.
 */

import { buildCandidates, type Candidate, type CandidateRoots } from "../context-search-candidates.js";
import type { UnifiedResult } from "../context-search-shared.js";

/** Catalogue rows carry their own names and sizes; no root is involved. */
const NO_ROOTS: CandidateRoots = { foldRoots: new Map(), workspaceRoots: new Map() };

export function catalogueCandidates(rows: readonly UnifiedResult[]): Candidate[] {
  return buildCandidates(rows, NO_ROOTS).candidates;
}

export function mergeCatalogue(sent: readonly Candidate[], catalogue: readonly Candidate[]): Candidate[] {
  if (catalogue.length === 0) {
    return [...sent];
  }
  const listed = new Map(catalogue.map((candidate) => [`${candidate.kind}:${candidate.id}`, candidate]));
  const kept: Candidate[] = [];
  const exact = new Map<string, Candidate["exact"]>();
  for (const candidate of sent) {
    const key = `${candidate.kind}:${candidate.id}`;
    if ((candidate.kind === "skill" || candidate.kind === "tool") && listed.has(key)) {
      if (candidate.exact) {
        exact.set(key, candidate.exact);
      }
      continue;
    }
    kept.push(candidate);
  }
  const added = catalogue.map((candidate) => {
    const flag = exact.get(`${candidate.kind}:${candidate.id}`);
    return flag ? { ...candidate, exact: flag } : candidate;
  });
  return [...kept, ...added];
}
