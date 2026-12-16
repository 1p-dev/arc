/**
 * Bounded near-miss suggestions for unknown `context_search` `sources` entries.
 *
 * Security invariant: callers pass ONLY sources the current chat is already
 * authorised to search. This module never widens access, never auto-searches a
 * suggestion, and returns null on ambiguous ties or inputs outside strict length
 * and edit-distance bounds.
 */

export type SearchableSourceHintCandidate = {
  /** Exact ref (or source id) accepted by `sources: [...]`. */
  ref: string;
  /** Optional instance memory-space slug also accepted by `sources: [...]`. */
  slug?: string;
};

const MAX_INPUT_LENGTH = 256;
const MAX_CANDIDATES = 500;
const LONG_REF_MIN_LENGTH = 20;
const LONG_REF_MAX_DISTANCE = 3;
const SHORT_NAME_MAX_DISTANCE = 2;

const SCHEME_WITH_AUTHORITY = /^(arc:\/\/[^/]+\/|fold-community:\/\/[^/]+\/)/i;
const FOLD_SPACE_SCHEME = /^fold-space:/i;

function schemePrefix(value: string): string | null {
  const withAuthority = SCHEME_WITH_AUTHORITY.exec(value);
  if (withAuthority) {
    return withAuthority[1].toLowerCase();
  }
  if (FOLD_SPACE_SCHEME.test(value)) {
    return "fold-space:";
  }
  return null;
}

function maxDistanceFor(targetLength: number): number {
  if (targetLength >= LONG_REF_MIN_LENGTH) {
    return LONG_REF_MAX_DISTANCE;
  }
  return Math.min(SHORT_NAME_MAX_DISTANCE, Math.floor(targetLength / 4));
}

/**
 * Banded Optimal String Alignment (Damerau-Levenshtein) distance with early exit.
 * Returns `maxDist + 1` as soon as the true distance cannot be `<= maxDist`.
 * Runs in O(len * (2 * maxDist + 1)) time and O(len) space.
 */
export function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const n = a.length;
  const m = b.length;
  const limit = maxDist + 1;
  if (maxDist < 0 || Math.abs(n - m) > maxDist) {
    return limit;
  }
  if (a === b) {
    return 0;
  }
  if (n === 0) {
    return m <= maxDist ? m : limit;
  }
  if (m === 0) {
    return n <= maxDist ? n : limit;
  }

  let prev2 = Array.from({ length: m + 1 }, () => limit);
  let prev1 = Array.from({ length: m + 1 }, () => limit);
  let curr = Array.from({ length: m + 1 }, () => limit);
  for (let j = 0; j <= Math.min(m, maxDist); j++) {
    prev1[j] = j;
  }

  for (let i = 1; i <= n; i++) {
    const start = Math.max(1, i - maxDist);
    const end = Math.min(m, i + maxDist);
    curr.fill(limit);
    if (i <= maxDist) {
      curr[0] = i;
    }
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);

    for (let j = start; j <= end; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let best = Math.min(prev1[j] + 1, curr[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        best = Math.min(best, prev2[j - 2] + 1);
      }
      curr[j] = best;
      if (best < rowMin) {
        rowMin = best;
      }
    }

    if (rowMin > maxDist) {
      return limit;
    }
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }

  return prev1[m] <= maxDist ? prev1[m] : limit;
}

function candidateDistance(
  inputLower: string,
  inputPrefix: string | null,
  candidate: SearchableSourceHintCandidate,
): number | null {
  const refLower = candidate.ref.trim().toLowerCase();
  if (!refLower) {
    return null;
  }

  if (inputPrefix !== null) {
    if (!refLower.startsWith(inputPrefix)) {
      return null;
    }
    const inputTail = inputLower.slice(inputPrefix.length);
    const refTail = refLower.slice(inputPrefix.length);
    const maxDist = maxDistanceFor(refTail.length);
    if (maxDist <= 0) {
      return null;
    }
    const dist = boundedEditDistance(inputTail, refTail, maxDist);
    return dist >= 1 && dist <= maxDist ? dist : null;
  }

  // Non-ref input (bare slug, `fold:<slug>`, or plain source id).
  let best: number | null = null;
  const targets: string[] = [];
  if (!schemePrefix(refLower)) {
    targets.push(refLower);
  }
  const slugLower = candidate.slug?.trim().toLowerCase();
  if (slugLower) {
    targets.push(slugLower);
    if (inputLower.startsWith("fold:")) {
      targets.push(`fold:${slugLower}`);
    }
  }
  for (const target of targets) {
    const maxDist = maxDistanceFor(target.length);
    if (maxDist <= 0) {
      continue;
    }
    const dist = boundedEditDistance(inputLower, target, maxDist);
    if (dist >= 1 && dist <= maxDist && (best === null || dist < best)) {
      best = dist;
    }
  }
  return best;
}

/**
 * Find the single closest authorised source to a rejected `unknown_source` name,
 * or null when no unique close match exists within strict edit-distance bounds.
 */
export function closestSearchableSource(
  unknownName: string,
  candidates: readonly SearchableSourceHintCandidate[],
): SearchableSourceHintCandidate | null {
  const trimmed = unknownName.trim();
  if (!trimmed || trimmed.length > MAX_INPUT_LENGTH || candidates.length === 0) {
    return null;
  }
  const inputLower = trimmed.toLowerCase();
  const inputPrefix = schemePrefix(inputLower);
  const limit = Math.min(candidates.length, MAX_CANDIDATES);

  let bestCandidate: SearchableSourceHintCandidate | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let tied = false;

  for (let i = 0; i < limit; i++) {
    const candidate = candidates[i];
    const dist = candidateDistance(inputLower, inputPrefix, candidate);
    if (dist === null) {
      continue;
    }
    if (dist < bestDist) {
      bestDist = dist;
      bestCandidate = candidate;
      tied = false;
    } else if (dist === bestDist && bestCandidate && candidate.ref !== bestCandidate.ref) {
      tied = true;
    }
  }

  return tied ? null : bestCandidate;
}
