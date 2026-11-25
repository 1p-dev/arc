/**
 * Which checkout is the record repository when a workspace holds several whose
 * origin names it (two clones, a copy somebody planted). A pure decision over
 * what the search read.
 *
 * This is hygiene, not a boundary: the files of a project's own workspaces are
 * the project's own to plant, and project boundaries are soft (a sandboxed
 * agent is the real boundary). The choice keeps a stray clone from shadowing
 * the real one by sorting first, and never decides what an agent may read.
 */

export type Candidate = {
  /** The branch HEAD is on (null when detached) and when HEAD or its ref last changed (ms). */
  facts: { branch: string | null; touched: number };
  /** The repository's facts from its memory space: the branch Fold indexes, when it says one. */
  wanted: { branch?: string | null };
};

function onWantedBranch(candidate: Candidate): boolean {
  const wanted = candidate.wanted.branch;
  return wanted !== undefined && wanted !== null && candidate.facts.branch === wanted;
}

/**
 * The checkout on the memory space's branch; else the one touched most lately; of equals the first, as the search
 * finds them in name order. Null when there are none.
 */
export function chooseCheckout<T extends Candidate>(candidates: readonly T[]): T | null {
  let best: T | null = null;
  for (const candidate of candidates) {
    if (best === null) {
      best = candidate;
    } else if (onWantedBranch(candidate) !== onWantedBranch(best)) {
      best = onWantedBranch(candidate) ? candidate : best;
    } else if (candidate.facts.touched > best.facts.touched) {
      best = candidate;
    }
  }
  return best;
}
