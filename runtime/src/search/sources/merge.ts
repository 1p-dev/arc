/**
 * The merge of a ranked search, after the run: the query angles as one list,
 * one candidate for each thing, and the budget that decides which candidates
 * the ranker reads. Pure: the candidates are built in between
 * (`context-search-candidates.ts`), from the hits these lists hand on.
 *
 * The budget reads where a candidate waits from the bucket its source
 * declared (`SearchSource.bucket`), never from the source's name, so a new
 * source joins the budget by declaring its bucket.
 */

import type { Candidate } from "../context-search-candidates.js";
import type { SourceBucket, SourceHit } from "./types.js";

// ---------------------------------------------------------------------------
// Query angles
// ---------------------------------------------------------------------------

function resultIdentity(result: SourceHit): string {
  // A Fold file is one file whichever chunk each query angle matched best.
  const where = result.filePath ?? result.path;
  return `${result.provider}\u0000${result.type ?? ""}\u0000${where}`;
}

/**
 * The query angles as one list: round-robin by rank across the angles, so
 * each keeps its native order, and the first sighting of a hit wins. Raw
 * mode's content merge is deliberately not used: two different jobs with the
 * same long title are two jobs.
 */
export function mergeQueryAngles(angles: ReadonlyArray<readonly SourceHit[]>): SourceHit[] {
  const out: SourceHit[] = [];
  const seen = new Set<string>();
  const longest = Math.max(0, ...angles.map((angle) => angle.length));
  for (let rank = 0; rank < longest; rank++) {
    for (const angle of angles) {
      const result = angle[rank];
      if (!result) {
        continue;
      }
      const identity = resultIdentity(result);
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      out.push(result);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

/** Lower wins. The skills catalogue's row carries the whole description and
 *  the name skills_load takes; the full-text row and Fold's copy of the file
 *  are the same skill seen from further away. */
function skillPriority(candidate: Candidate): number {
  if (candidate.source === "skills") {
    return 0;
  }
  return candidate.kind === "skill" ? 1 : 2;
}

/** A memory source's row (Fold's) carries a summary and a line range; the
 *  full-text row only a path. */
function filePriority(candidate: Candidate): number {
  return candidate.bucket === "memory" ? 0 : 1;
}

/** The agent registry's row carries the domain and strengths. */
function agentPriority(candidate: Candidate): number {
  return candidate.source === "agents" ? 0 : 1;
}

function mergeGroups(
  candidates: Candidate[],
  keyOf: (candidate: Candidate) => string | undefined,
  priority: (candidate: Candidate) => number,
  groupQualifies: (group: readonly Candidate[]) => boolean = () => true,
): Candidate[] {
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = keyOf(candidate);
    if (!key) {
      continue;
    }
    const group = groups.get(key);
    if (group) {
      group.push(candidate);
    } else {
      groups.set(key, [candidate]);
    }
  }
  const losers = new Set<Candidate>();
  const winners = new Map<Candidate, Candidate>();
  for (const group of groups.values()) {
    if (group.length < 2 || !groupQualifies(group)) {
      continue;
    }
    const winner = group.toSorted((a, b) => priority(a) - priority(b))[0];
    const sources = [...new Set(group.flatMap((candidate) => candidate.sources))];
    winners.set(winner, { ...winner, sources });
    for (const candidate of group) {
      if (candidate !== winner) {
        losers.add(candidate);
      }
    }
  }
  return candidates
    .filter((candidate) => !losers.has(candidate))
    .map((candidate) => winners.get(candidate) ?? candidate);
}

/**
 * One candidate per thing (decision 12). A skill found by the skills catalogue,
 * as a full-text `skill:` row and as its SKILL.md under Fold is one skill, and
 * the catalogue's row wins. A file found by Fold and by full-text search is one
 * file when both resolve to the same absolute path, and Fold's row wins. An
 * agent found by the registry and the full-text index is one agent. The winner
 * keeps its own place in its own source's order and carries every source.
 */
export function mergeDuplicateCandidates(candidates: readonly Candidate[]): Candidate[] {
  let merged = mergeGroups(
    [...candidates],
    (candidate) =>
      candidate.kind === "skill" || candidate.kind === "file" || candidate.kind === "memory"
        ? candidate.skillName
        : undefined,
    skillPriority,
    // Two SKILL.md files that share a folder name are two files; they fold
    // into a skill only when the skill itself was found.
    (group) => group.some((candidate) => candidate.kind === "skill"),
  );
  merged = mergeGroups(
    merged,
    (candidate) => (candidate.kind === "file" || candidate.kind === "memory" ? candidate.fileKey : undefined),
    filePriority,
  );
  merged = mergeGroups(
    merged,
    (candidate) => (candidate.kind === "agent" ? candidate.agentId : undefined),
    agentPriority,
  );
  // One message copied to several chats (an a2a briefing sent to three
  // agents) is one candidate: the first the index returned, its best match.
  merged = mergeGroups(
    merged,
    (candidate) => (candidate.kind === "chat" ? candidate.contentKey : undefined),
    () => 0,
  );
  return merged;
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

/** A bucket of the budget: the sources that declare it share its places. */
export type BudgetBucket = { name: SourceBucket; share: number };

export type BudgetPlan = {
  buckets: readonly BudgetBucket[];
  total: number;
  /** A source's own cap, applied before bucketing. */
  capOf: (budgetSource: string) => number;
};

/** Take one item from each queue in turn until all are empty. */
function alternate(queues: ReadonlyArray<readonly Candidate[]>): Candidate[] {
  const out: Candidate[] = [];
  const longest = Math.max(0, ...queues.map((queue) => queue.length));
  for (let index = 0; index < longest; index++) {
    for (const queue of queues) {
      if (queue[index]) {
        out.push(queue[index]);
      }
    }
  }
  return out;
}

/**
 * The memory bucket's order: every memory source's top two first (its first,
 * then its second, source by source, so a small source is never crowded out),
 * then everything else by best Fold score across sources. A name match stays
 * ahead of the rest, as it is at the front of its own source.
 */
function memoryOrder(queues: ReadonlyArray<readonly Candidate[]>): Candidate[] {
  const firsts = alternate(queues.map((queue) => queue.slice(0, 2)));
  const rest = queues
    .flatMap((queue) => queue.slice(2))
    .toSorted(
      (a, b) =>
        Number(b.nameMatch === true) - Number(a.nameMatch === true) ||
        (b.retrievalScore ?? -1) - (a.retrievalScore ?? -1),
    );
  return [...firsts, ...rest];
}

/**
 * The budget, in two levels (operator's steer, 2026-09-25). Each source is cut
 * to its own cap in its own order, which already has name matches first. The
 * candidates of the sources the call named (`Candidate.named`) go first,
 * alternating between those sources, and count against their bucket's share
 * and the total. Each bucket then takes up to what is left of its share: the
 * memory bucket in `memoryOrder`, a bucket of two sources alternating between
 * them, any other in its source's order. What the shares leave of the total
 * goes round the buckets that still have candidates, one place each in turn,
 * until the total is reached or nothing is left. Whatever does not fit is
 * returned, for the drop log.
 */
export function fillBucketBudget(
  candidates: readonly Candidate[],
  plan: BudgetPlan,
): { sent: Candidate[]; overBudget: Candidate[] } {
  const overBudget: Candidate[] = [];
  const bySource = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const queue = bySource.get(candidate.budgetSource) ?? [];
    if (queue.length >= plan.capOf(candidate.budgetSource)) {
      overBudget.push(candidate);
      continue;
    }
    queue.push(candidate);
    bySource.set(candidate.budgetSource, queue);
  }

  // What the call named, first: never cut for a source it did not name.
  const named = alternate(
    [...bySource.values()].map((queue) => queue.filter((candidate) => candidate.named)).filter((q) => q.length > 0),
  );
  const namedSent = named.slice(0, plan.total);
  overBudget.push(...named.slice(plan.total));

  // Each queue waits in the bucket its source declared. A hit from no
  // planned source, which declared none, still competes, for spare places only.
  const buckets: Array<{ name: string; share: number }> = [...plan.buckets, { name: "other", share: 0 }];
  const sourcesOf = buckets.map(() => [] as Candidate[][]);
  for (const whole of bySource.values()) {
    const queue = whole.filter((candidate) => !candidate.named);
    if (queue.length === 0) {
      continue;
    }
    const index = plan.buckets.findIndex((bucket) => bucket.name === queue[0].bucket);
    sourcesOf[index === -1 ? buckets.length - 1 : index].push(queue);
  }
  const queues = buckets.map((bucket, index) =>
    bucket.name === "memory" ? memoryOrder(sourcesOf[index]) : alternate(sourcesOf[index]),
  );

  const taken = queues.map(() => 0);
  let left = plan.total - namedSent.length;
  buckets.forEach((bucket, index) => {
    const namedHere = namedSent.filter((candidate) => candidate.bucket === bucket.name).length;
    const share = Math.min(Math.max(0, bucket.share - namedHere), queues[index].length, left);
    taken[index] = share;
    left -= share;
  });
  while (left > 0 && queues.some((queue, index) => taken[index] < queue.length)) {
    for (let index = 0; index < queues.length && left > 0; index++) {
      if (taken[index] < queues[index].length) {
        taken[index]++;
        left--;
      }
    }
  }

  const chosen = queues.map((queue, index) => queue.slice(0, taken[index]));
  for (const [index, queue] of queues.entries()) {
    overBudget.push(...queue.slice(taken[index]));
  }
  // Sent round the buckets, so the head of the list mixes kinds.
  return { sent: [...namedSent, ...alternate(chosen)], overBudget };
}
