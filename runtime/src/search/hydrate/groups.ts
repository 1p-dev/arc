/**
 * Judging per source group
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md,
 * "The judge"). The candidates are split by group; each group is judged as
 * soon as it is ready and in parallel with the others, so a slow source does
 * not hold back the skills. The probabilities are against the same brief, so
 * the groups merge into one ranking.
 *
 * This module owns the split and the merge. The judge call itself is the
 * deps' (`judgeGroup`), so the judge lane can give each group its own ask and
 * split a large group into parallel calls without touching the flow here.
 */

import type { Candidate } from "../context-search-candidates.js";
import type { RankerRun } from "../context-search-ranked.js";
import { assignCandidateKeys, joinRankerScores, type KeyedCandidate } from "../context-search-rankers.js";
import { groupOfKind, HYDRATE_GROUPS, type HydrateGroup, type JudgedCandidate } from "./plan.js";

export type GroupedCandidates = ReadonlyMap<HydrateGroup, readonly Candidate[]>;

export function groupCandidates(candidates: readonly Candidate[]): GroupedCandidates {
  const groups = new Map<HydrateGroup, Candidate[]>();
  for (const group of HYDRATE_GROUPS) {
    groups.set(group, []);
  }
  for (const candidate of candidates) {
    groups.get(groupOfKind(candidate.kind))!.push(candidate);
  }
  return groups;
}

/** One group's judge call: the brief, the keyed candidates, the group name. */
export type JudgeGroup = (group: HydrateGroup, brief: string, keyed: readonly KeyedCandidate[]) => Promise<RankerRun>;

export type GroupJudgement = {
  group: HydrateGroup;
  run: RankerRun;
  keyed: readonly KeyedCandidate[];
};

/**
 * Judge every non-empty group in parallel. A group whose judge failed is
 * reported with its failure and contributes no probabilities; the others
 * still make a result.
 */
export async function judgeGroups(
  groups: GroupedCandidates,
  brief: string,
  judgeGroup: JudgeGroup,
): Promise<GroupJudgement[]> {
  const jobs: Promise<GroupJudgement>[] = [];
  for (const [group, candidates] of groups) {
    if (candidates.length === 0) {
      continue;
    }
    // Keys are unique within a group; the group name makes them unique across.
    const keyed = assignCandidateKeys(candidates).map(({ key, candidate }) => ({ key: `${group}-${key}`, candidate }));
    jobs.push(judgeGroup(group, brief, keyed).then((run) => ({ group, run, keyed })));
  }
  return Promise.all(jobs);
}

export type MergedJudgement = {
  judged: JudgedCandidate[];
  /** Groups whose judge did not answer, with the reason. */
  failed: Array<{ group: HydrateGroup; reason: string }>;
  /** The model that answered, from the first group that did. */
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

/**
 * One ranking across the groups, best first. `sizeOf` gives each candidate
 * its cost; a candidate the judge did not score is left out, since the
 * selector cannot place what has no probability.
 */
export function mergeJudgements(
  judgements: readonly GroupJudgement[],
  sizeOf: (candidate: Candidate) => number,
  omittedBelow?: number,
): MergedJudgement {
  const judged: JudgedCandidate[] = [];
  const failed: MergedJudgement["failed"] = [];
  let model: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  for (const { group, run, keyed } of judgements) {
    if (!run.ok) {
      failed.push({ group, reason: run.reason });
      latencyMs = Math.max(latencyMs, run.latencyMs);
      continue;
    }
    model ??= run.model;
    inputTokens += run.inputTokens ?? 0;
    outputTokens += run.outputTokens ?? 0;
    latencyMs = Math.max(latencyMs, run.latencyMs);
    const { ranked } = joinRankerScores(keyed, run.scores, omittedBelow);
    for (const { candidate, probability } of ranked) {
      judged.push({ candidate, probability, sizeBytes: sizeOf(candidate), group });
    }
  }
  judged.sort((a, b) => b.probability - a.probability);
  return { judged, failed, model, inputTokens, outputTokens, latencyMs };
}
