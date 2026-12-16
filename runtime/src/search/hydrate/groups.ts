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

import type { HelperKind } from "../../agents/routing/helper-model.js";
import type { Candidate } from "../context-search-candidates.js";
import type { RankerRun } from "../context-search-ranked.js";
import {
  assignCandidateKeys,
  CHAT_RANKER_FLOOR,
  joinRankerScores,
  type KeyedCandidate,
} from "../context-search-rankers.js";
import { groupOfKind, HYDRATE_GROUPS, namedThenBest, type HydrateGroup, type JudgedCandidate } from "./plan.js";
import { problemText } from "./problems.js";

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

/**
 * A group's judgement: the ranker's run, and, when the group was split into
 * parallel calls and some of them failed while others answered, how many there
 * were, how many failed and why. A failed call's candidates go unscored.
 */
export type GroupRun = RankerRun & { parts?: number; failedParts?: number; partFailure?: string };

/** One group's judge call: the brief, the keyed candidates, the group name. */
export type JudgeGroup = (group: HydrateGroup, brief: string, keyed: readonly KeyedCandidate[]) => Promise<GroupRun>;

/**
 * A group the judge did not wholly answer: every call failed (the group went
 * unjudged), or some of its calls did (`failedParts` of `parts`), whose
 * candidates were left out unscored.
 */
export type UnjudgedGroup = { group: HydrateGroup; reason: string; parts?: number; failedParts?: number };

export type GroupJudgement = {
  group: HydrateGroup;
  run: GroupRun;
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
    // A judge that throws is that group unjudged, never the whole search.
    const run = judgeGroup(group, brief, keyed).catch(
      (error: unknown) => ({ ok: false, reason: problemText(error), latencyMs: 0 }) as const,
    );
    jobs.push(run.then((answer) => ({ group, run: answer, keyed })));
  }
  return Promise.all(jobs);
}

export type MergedJudgement = {
  judged: JudgedCandidate[];
  /** Groups whose judge did not answer, or answered for only some of its calls, with the reason. */
  failed: UnjudgedGroup[];
  /** The model that answered, from the first group that did. */
  model: string | null;
  /** The ranker kind that answered, when failover moved from judgement to chat. */
  kind?: HelperKind;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

/**
 * One ranking across the groups, a named source's first, then best first
 * (`namedThenBest`). `sizeOf` gives each candidate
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
  let kind: HelperKind | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  for (const { group, run, keyed } of judgements) {
    if (!run.ok) {
      failed.push({ group, reason: run.reason });
      latencyMs = Math.max(latencyMs, run.latencyMs);
      continue;
    }
    if (run.failedParts !== undefined && run.failedParts > 0) {
      // Some of the group's calls failed: their candidates are unscored and
      // left out, which the result must say rather than drop in silence.
      failed.push({
        group,
        reason: run.partFailure || "a judge call failed",
        parts: run.parts ?? run.failedParts,
        failedParts: run.failedParts,
      });
    }
    model ??= run.model;
    kind ??= run.kind;
    inputTokens += run.inputTokens ?? 0;
    outputTokens += run.outputTokens ?? 0;
    latencyMs = Math.max(latencyMs, run.latencyMs);
    const groupOmittedBelow = run.kind === "chat" ? CHAT_RANKER_FLOOR : omittedBelow;
    const { ranked } = joinRankerScores(keyed, run.scores, groupOmittedBelow);
    for (const { candidate, probability } of ranked) {
      judged.push({ candidate, probability, sizeBytes: sizeOf(candidate), group });
    }
  }
  judged.sort(namedThenBest);
  return { judged, failed, model, ...(kind ? { kind } : {}), inputTokens, outputTokens, latencyMs };
}
