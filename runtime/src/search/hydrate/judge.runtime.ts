/**
 * The hydrated call's judge calls: a group's parts through the judge service
 * in parallel, or one prompt per group through the chat route when the helper
 * is a chat model. Mirrors `context-search-ranker.runtime.ts`, with this
 * call's own ask (`judge.ts`). Each call keeps the ranker's deadline, and the
 * parts of a group share the wall time.
 *
 * A `*.runtime.ts` boundary: imported only by the hydrated search's runtime
 * deps, themselves loaded lazily.
 */

import { answerWithin, reasonOf, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import type { HelperChoice } from "../../agents/routing/helper-model.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge } from "../../judge/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { RankedSearchDeps, RankerRun } from "../context-search-ranked.js";
import type { RankedSearchRuntimeContext } from "../context-search-ranker.runtime.js";
import {
  CHAT_RANKER_NEXT_ENTRY_RESERVE_MS,
  chatRankerMaxTokens,
  parseRankingScores,
  RANKER_DEADLINE_MS,
  scoresFromJudgement,
} from "../context-search-rankers.js";
import type { JudgeGroup } from "./groups.js";
import {
  buildGroupRankingPrompt,
  buildHydratedJudgeRequest,
  mergePartRuns,
  planJudgeParts,
  toJudgePart,
  type JudgePart,
  type JudgeSituation,
} from "./judge.js";
import type { HydrateGroup } from "./plan.js";

const subsystem = createSubsystemLogger("context-search");

/** What the judge logs: counts and reasons, never a candidate's text. */
export type HydratedJudgeLog = {
  group: HydrateGroup;
  parts: number;
  failedParts: number;
  reason: string;
};

/** What the judge may be given beyond the brief, and where its line goes. */
export type HydratedJudgeOptions = {
  /** The situation beside the brief, when the runtime has one (judge.ts). */
  situation?: JudgeSituation;
  log?: (entry: HydratedJudgeLog) => void;
};

async function judgePart(
  ctx: RankedSearchRuntimeContext,
  choice: HelperChoice,
  brief: string,
  part: JudgePart,
  situation?: JudgeSituation,
): Promise<RankerRun> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const deadlineMs = RANKER_DEADLINE_MS.judgement;
  try {
    const { state, questions } = buildHydratedJudgeRequest(brief, part.keyed, situation);
    const result = await answerWithin(
      judge({
        state,
        questions,
        model: `${choice.provider}/${choice.model}`,
        cfg: ctx.config,
        agentDir: ctx.agentDir,
        deadlineMs,
      }),
      deadlineMs + 500,
      "the judge",
    );
    return {
      ok: true,
      scores: scoresFromJudgement(result),
      model: result.model,
      latencyMs: result.latencyMs,
      ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}), // secret-scan-ok: token counts
    };
  } catch (error) {
    return { ok: false, reason: reasonOf(error, "the judge failed"), latencyMs: now() - started };
  }
}

async function chatGroup(
  ctx: RankedSearchRuntimeContext,
  choice: HelperChoice,
  brief: string,
  part: JudgePart,
  situation?: JudgeSituation,
): Promise<RankerRun> {
  const run = await runHelperChatChain(ctx, choice, {
    message: buildGroupRankingPrompt(brief, part.keyed, situation),
    read: parseRankingScores,
    deadlineMs: RANKER_DEADLINE_MS.chat,
    nextEntryReserveMs: CHAT_RANKER_NEXT_ENTRY_RESERVE_MS,
    maxTokens: chatRankerMaxTokens, // secret-scan-ok: a token budget
    noun: "the judge",
    logLabel: "context_search judge",
  });
  if (!run.ok) {
    return run;
  }
  const { ok, value, ...rest } = run;
  return { ok, scores: value, ...rest };
}

/**
 * The hydrated search's `judgeGroup`. The helper is chosen once for every
 * group of the call. A judgement model gets the group's parts in parallel; a
 * chat model gets one prompt for the group. Scores come back under the
 * group's keys either way.
 */
export function createHydratedJudge(
  ctx: RankedSearchRuntimeContext,
  ranker: Pick<RankedSearchDeps, "chooseRanker" | "noRankerReason">,
  options: HydratedJudgeOptions = {},
): JudgeGroup {
  const { situation } = options;
  const log =
    options.log ??
    ((entry: HydratedJudgeLog) => {
      subsystem.warn("hydrated judge part failed", { ...entry, agentId: ctx.agentId });
    });
  let chosen: HelperChoice | null | undefined;
  return async (group, brief, keyed) => {
    if (chosen === undefined) {
      chosen = ranker.chooseRanker();
    }
    const choice = chosen;
    if (!choice) {
      return { ok: false, reason: ranker.noRankerReason?.() ?? "no ranker", latencyMs: 0 };
    }
    if (choice.kind === "chat") {
      const part = toJudgePart(keyed);
      return mergePartRuns([{ part, run: await chatGroup(ctx, choice, brief, part, situation) }]);
    }
    const family = curatedTokenizerFamily(choice.provider, choice.model);
    const parts = planJudgeParts(group, brief, keyed, family, situation);
    const runs = await Promise.all(
      parts.map(async (part) => ({ part, run: await judgePart(ctx, choice, brief, part, situation) })),
    );
    const failed = runs.filter(({ run }) => !run.ok);
    // A group that failed whole is the search's to report (`failedGroups`);
    // a part lost while others answered is logged here, where it is dropped.
    if (failed.length > 0 && failed.length < runs.length) {
      const reasons = new Set(failed.map(({ run }) => (run.ok ? "" : run.reason)));
      log({ group, parts: runs.length, failedParts: failed.length, reason: [...reasons].join("; ") });
    }
    return mergePartRuns(runs);
  };
}
