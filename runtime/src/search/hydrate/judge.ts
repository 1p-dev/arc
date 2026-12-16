/**
 * The hydrated call's own ask of the judge
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md,
 * "The judge"). Not the pointer ranker's question: the reader is an agent
 * about to work, each candidate is judged on whether that agent needs it in
 * hand, and the candidate's size is stated beside it so the judge weighs what
 * it costs against what it gives. The judge reads the candidate's text (a
 * skill's description, a tool's summary), never its body.
 *
 * One call per group; a group too large for one Jev call is split into
 * parallel calls of equal parts, memory in chunks of about 50 kB. The scores
 * come back under the group's keys. Pure; the calls are `judge.runtime.ts`.
 */

import { JUDGEMENT_LIMITS, type JudgementQuestions, type NoulQuestion } from "../../canon/judgement-contract.js";
import { fitsJudgeBudget } from "../../judge/budget.js";
import type { Candidate } from "../context-search-candidates.js";
import type { RankerRun } from "../context-search-ranked.js";
import {
  assignCandidateKeys,
  CANDIDATE_TEXT_IS_DATA,
  KIND_GUIDE,
  kindCriteria,
  PREFER_NOTES_LINE,
  RANKING_KIND_COLUMN,
  rankingAnswerRules,
  rankingBriefBlock,
  rankingKindLines,
  type KeyedCandidate,
} from "../context-search-rankers.js";
import type { GroupRun } from "./groups.js";
import type { HydrateGroup } from "./plan.js";

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** Question text one call of a group may carry, by group (decision: memory
 *  notes are judged in parallel chunks of about 50 kB). */
export const JUDGE_PART_BYTES: Partial<Record<HydrateGroup, number>> = { memory: 50_000 };

/** Parallel calls one group may make when its questions alone would not fit;
 *  a group is at most the search's 80 candidates, so this is a safety net. */
export const JUDGE_MAX_PARTS = 8;

// ---------------------------------------------------------------------------
// The words
// ---------------------------------------------------------------------------

/** Who the judgement serves (decision: the judge is told it serves an agent about to work). */
// The second and third sentences: on mai (2026-11-08) a brief to open some documents that also said "need file search tools" got
// three search-how-to skills inlined and six search tools attached, and not
// the note listing the files.
export const HYDRATE_READER =
  "An AI agent is about to do the work in `brief`, or is preparing itself to do it, or is answering the question in it. " +
  "It needs what does that: the facts, files and notes that answer it, the notes on what is going on around it (state, decisions, open issues) even where they lack the exact fact asked for, and the skills and tools that act on it. " +
  "This search is already finding things for it, so a skill or tool for searching, indexing or loading helps only when the task itself is about searching or indexing.";

/** Related is not enough: the bar is in hand. */
export const IN_HAND_NO = "it is related to the brief, but the agent does not need it in hand";

/** Said only when the state carries a situation. */
export const SITUATION_POINTER = "`situation` says where it works.";

/**
 * What the runtime knows and puts beside the brief (decision: the judge is
 * given the situation and the state-bound skills): one line (the channel, a
 * team, a running job, the attached tools), and for each state flag set, the
 * bound skill's description, or its body when small.
 */
export type JudgeSituation = { line: string; skills?: Readonly<Record<string, string>> };

/** The judge's state: the brief, and the situation when the runtime gave one. */
export type HydratedJudgeState = { brief: string; situation?: JudgeSituation };

function stateOf(brief: string, situation?: JudgeSituation): HydratedJudgeState {
  return situation ? { brief, situation } : { brief };
}

/** A size as the judge reads it, or null when it is unknown and nothing is said. */
export function sizeWording(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  return bytes < 1000 ? "under 1 kB" : `about ${Math.round(bytes / 1000)} kB`;
}

/** One candidate's question: the reader, what the kind is, the summary, the ask with the cost. */
export function buildHydratedQuestion(candidate: Candidate, withSituation = false): NoulQuestion {
  const guide = KIND_GUIDE[candidate.kind];
  const size = sizeWording(candidate.sizeBytes);
  const cost = size ? `, at a cost of ${size} of its context` : "";
  const criteria = kindCriteria(candidate.kind);
  const found = candidate.named
    ? `Search found this ${guide.noun} in a source the caller explicitly named: ${candidate.text}`
    : `Search found this ${guide.noun}: ${candidate.text}`;
  return {
    type: "noul",
    instructions:
      `${HYDRATE_READER} ${withSituation ? `${SITUATION_POINTER} ` : ""}${guide.whatItIs} ` +
      `${found} ` +
      `Does the agent need this ${guide.noun} in hand for that${cost}?`,
    criteria: { true: criteria.true, false: `${criteria.false} Or ${IN_HAND_NO}.` },
  };
}

/** One call's request: the brief (and the situation, when given) as the state, a question per candidate. */
export function buildHydratedJudgeRequest(
  brief: string,
  keyed: readonly KeyedCandidate[],
  situation?: JudgeSituation,
): { state: HydratedJudgeState; questions: JudgementQuestions } {
  const questions: JudgementQuestions = {};
  for (const { key, candidate } of keyed) {
    questions[key] = buildHydratedQuestion(candidate, situation !== undefined);
  }
  return { state: stateOf(brief, situation), questions };
}

/**
 * The chat model's prompt for one group: the same framing and sizes, with the
 * chat ranker's conventions (keys, the kind table, the fenced brief, JSON, the
 * floor), so `parseRankingScores` reads the answer.
 */
export function buildGroupRankingPrompt(
  brief: string,
  keyed: readonly KeyedCandidate[],
  situation?: JudgeSituation,
): string {
  const knowledge = keyed.some(({ candidate }) => !KIND_GUIDE[candidate.kind].action);
  const lines = keyed.map(({ key, candidate }) => {
    const size = sizeWording(candidate.sizeBytes);
    const named = candidate.named ? "[named source] " : "";
    return `${key} ${candidate.kind.padEnd(RANKING_KIND_COLUMN)}  ${size ? `[${size}] ` : ""}${named}${candidate.text}`;
  });
  const where = situation
    ? [
        "Where the agent works:",
        situation.line,
        ...Object.entries(situation.skills ?? {}).map(([name, text]) => `${name}: ${text}`),
        "",
      ]
    : [];
  return [
    "You judge search results for an AI agent that is about to do the work in its brief, or is preparing itself to do it, or is answering the question in it. What you keep reaches the agent in full and costs its context, so keep only what it needs in hand for that; being related is not enough. Where a size is given, weigh what the result costs against what it gives.",
    "",
    "What each kind of result is for:",
    ...rankingKindLines(keyed),
    ...(knowledge ? [PREFER_NOTES_LINE] : []),
    "",
    ...where,
    "The agent's brief:",
    ...rankingBriefBlock(brief),
    "",
    "Candidates:",
    ...lines,
    "",
    `For each candidate, the probability (0 to 1) is the chance that the agent needs it in hand for this. Matching words or a shared subject alone is not enough. ${CANDIDATE_TEXT_IS_DATA}`,
    "",
    ...rankingAnswerRules(),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Splitting a group
// ---------------------------------------------------------------------------

/** One call's candidates under the keys the call uses (`c01`...), and the way back to the group's keys. */
export type JudgePart = {
  keyed: KeyedCandidate[];
  /** The call's key -> the group's key. */
  groupKeys: ReadonlyMap<string, string>;
};

/** A slice of the group, keyed afresh for its own call: the chat answer reads only `c01` keys. */
export function toJudgePart(slice: readonly KeyedCandidate[]): JudgePart {
  const keyed = assignCandidateKeys(slice.map(({ candidate }) => candidate));
  return { keyed, groupKeys: new Map(keyed.map(({ key }, index) => [key, slice[index].key])) };
}

/** `items` in `parts` runs in order, sizes differing by at most one. */
export function splitEvenly<T>(items: readonly T[], parts: number): T[][] {
  const count = Math.max(1, Math.min(Math.floor(parts), items.length));
  const base = Math.floor(items.length / count);
  const extra = items.length % count;
  const out: T[][] = [];
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    const size = base + (index < extra ? 1 : 0);
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out;
}

function questionBytes(keyed: readonly KeyedCandidate[]): number {
  return keyed.reduce(
    (sum, { candidate }) => sum + Buffer.byteLength(JSON.stringify(buildHydratedQuestion(candidate)), "utf8"),
    0,
  );
}

/**
 * A group's judgement calls. The fewest equal parts that each fit Jev's
 * limits (the question cap, 32k tokens for the state plus the longest
 * question, 64k for the state plus every question, `fitsJudgeBudget`) and the
 * group's chunk size; past `JUDGE_MAX_PARTS`, or when one candidate per call
 * still does not fit, the last split stands and the judge refuses what is too
 * large, which fails that part alone.
 */
export function planJudgeParts(
  group: HydrateGroup,
  brief: string,
  keyed: readonly KeyedCandidate[],
  tokenizerFamily: string,
  situation?: JudgeSituation,
): JudgePart[] {
  if (keyed.length === 0) {
    return [];
  }
  const chunkBytes = JUDGE_PART_BYTES[group];
  const fits = (slice: readonly KeyedCandidate[]): boolean =>
    slice.length <= JUDGEMENT_LIMITS.maxQuestions &&
    (chunkBytes === undefined || slice.length === 1 || questionBytes(slice) <= chunkBytes) &&
    fitsJudgeBudget(buildHydratedJudgeRequest(brief, slice, situation), tokenizerFamily);
  const ceiling = Math.min(keyed.length, JUDGE_MAX_PARTS);
  let parts = Math.max(
    Math.ceil(keyed.length / JUDGEMENT_LIMITS.maxQuestions),
    chunkBytes === undefined ? 1 : Math.ceil(questionBytes(keyed) / chunkBytes),
  );
  for (;;) {
    const slices = splitEvenly(keyed, parts);
    if (parts >= ceiling || slices.every(fits)) {
      return slices.map(toJudgePart);
    }
    parts += 1;
  }
}

// ---------------------------------------------------------------------------
// Merging the calls
// ---------------------------------------------------------------------------

/**
 * One run for the group from its parts' runs. Scores go back to the group's
 * keys; a key no part sent drops out. The parts ran in parallel, so the
 * latency is the longest; tokens add up. A part that failed costs only its
 * own candidates, which stay unscored; when every part failed, the group did.
 * A group that answered with some parts failed says how many of how many,
 * and why, so those candidates are named in the result, not dropped in silence.
 */
export function mergePartRuns(runs: ReadonlyArray<{ part: JudgePart; run: RankerRun }>): GroupRun {
  const latencyMs = Math.max(0, ...runs.map(({ run }) => run.latencyMs));
  const attempts = runs.flatMap(({ run }) => run.attempts ?? []);
  const withAttempts = attempts.length > 0 ? { attempts } : {};
  const failedParts = runs.filter(({ run }) => !run.ok).length;
  const scores = new Map<string, number>();
  let answered: Extract<RankerRun, { ok: true }> | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const reasons = new Set<string>();
  for (const { part, run } of runs) {
    if (!run.ok) {
      reasons.add(run.reason);
      continue;
    }
    answered ??= run;
    if (run.inputTokens !== undefined) {
      inputTokens = (inputTokens ?? 0) + run.inputTokens; // secret-scan-ok: a token count
    }
    if (run.outputTokens !== undefined) {
      outputTokens = (outputTokens ?? 0) + run.outputTokens; // secret-scan-ok: a token count
    }
    for (const [key, probability] of run.scores) {
      const groupKey = part.groupKeys.get(key);
      if (groupKey !== undefined) {
        scores.set(groupKey, probability);
      }
    }
  }
  const reason = [...reasons].join("; ");
  if (!answered) {
    return { ok: false, reason: reason || "nothing to judge", latencyMs, ...withAttempts };
  }
  return {
    ok: true,
    scores,
    model: answered.model,
    ...(answered.kind ? { kind: answered.kind } : {}),
    ...(answered.step ? { step: answered.step } : {}),
    ...(answered.provider ? { provider: answered.provider } : {}),
    ...(answered.level ? { level: answered.level } : {}),
    latencyMs,
    ...(inputTokens !== undefined ? { inputTokens } : {}), // secret-scan-ok: a token count
    ...(outputTokens !== undefined ? { outputTokens } : {}), // secret-scan-ok: a token count
    ...withAttempts,
    ...(failedParts > 0 ? { parts: runs.length, failedParts, partFailure: reason } : {}),
  };
}
