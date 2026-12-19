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

import { answerWithin, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import { judgementPin, type HelperChoice } from "../../agents/routing/helper-model.js";
import { withHelperPoolScope } from "../../agents/routing/helper-model.runtime.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { judge, prepareJudgeTarget, type PreparedJudgeTarget } from "../../judge/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { RankedSearchDeps, RankerRun } from "../context-search-ranked.js";
import {
  isFallbackEligibleJudgementError,
  plainJudgementFailureReason,
  type RankedSearchRuntimeContext,
} from "../context-search-ranker.runtime.js";
import {
  CHAT_RANKER_NEXT_ENTRY_RESERVE_MS,
  chatRankerMaxTokens,
  parseRankingScores,
  RANKER_DEADLINE_MS,
  scoresFromJudgement,
  type KeyedCandidate,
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

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type JudgePartRun = RankerRun & { fallbackEligible?: boolean };

async function judgePart(
  ctx: RankedSearchRuntimeContext,
  choice: HelperChoice,
  brief: string,
  part: JudgePart,
  situation?: JudgeSituation,
  prepared?: PreparedJudgeTarget,
): Promise<JudgePartRun> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const deadlineMs = RANKER_DEADLINE_MS.judgement;
  try {
    const { state, questions } = buildHydratedJudgeRequest(brief, part.keyed, situation);
    // The part's call pays from the pool of the chat it searches for (its scope's, else the context's), as the ranker's.
    const result = await answerWithin(
      withHelperPoolScope(ctx, () =>
        judge({
          state,
          questions,
          ...judgementPin(choice),
          cfg: ctx.config,
          agentDir: ctx.agentDir,
          deadlineMs,
          ...(prepared ? { prepared } : {}),
        }),
      ),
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
    return {
      ok: false,
      reason: plainJudgementFailureReason(error, "the judge failed"),
      latencyMs: now() - started,
      fallbackEligible: isFallbackEligibleJudgementError(error),
    };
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
  return { ok, kind: "chat", step: choice.step, scores: value, ...rest };
}

/**
 * The hydrated search's `judgeGroup`. The helper is chosen once for every
 * group of the call. A decision model gets the group's parts in parallel; a
 * chat model gets one prompt for the group. Scores come back under the
 * group's keys either way.
 */
export function createHydratedJudge(
  ctx: RankedSearchRuntimeContext,
  ranker: Pick<RankedSearchDeps, "chooseRanker" | "noRankerReason" | "chooseChatFallback">,
  options: HydratedJudgeOptions = {},
): JudgeGroup {
  const { situation } = options;
  const log =
    options.log ??
    ((entry: HydratedJudgeLog) => {
      subsystem.warn("hydrated judge part failed", { ...entry, agentId: ctx.agentId });
    });
  let chosen: HelperChoice | null | undefined;
  let preparedPromise: Promise<PreparedJudgeTarget> | undefined;
  const fallbackToChat = async (
    brief: string,
    keyed: readonly KeyedCandidate[],
    judgementReason: string,
    startedAt: number,
  ) => {
    const chatChoice = ranker.chooseChatFallback?.();
    if (!chatChoice) {
      return null;
    }
    const now = ctx.now ?? Date.now;
    const part = toJudgePart(keyed);
    const chatRun = await chatGroup(ctx, chatChoice, brief, part, situation);
    if (chatRun.ok) {
      return mergePartRuns([{ part, run: { ...chatRun, latencyMs: now() - startedAt } }]);
    }
    return {
      ok: false as const,
      reason: `${judgementReason}; fallback ranker failed: ${chatRun.reason}`,
      latencyMs: now() - startedAt,
    };
  };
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
    if (parts.length === 0) {
      return mergePartRuns([]);
    }
    if (!preparedPromise) {
      // Prepared on the account of the same pool its parts are judged in, so the target is reused for them.
      preparedPromise = answerWithin(
        withHelperPoolScope(ctx, () =>
          prepareJudgeTarget({
            ...judgementPin(choice),
            cfg: ctx.config,
            agentDir: ctx.agentDir,
          }),
        ),
        RANKER_DEADLINE_MS.judgement + 500,
        "the judge",
      );
    }
    const now = ctx.now ?? Date.now;
    const prepareStarted = now();
    let prepared: PreparedJudgeTarget;
    try {
      prepared = await preparedPromise;
    } catch (error) {
      const reason = plainJudgementFailureReason(error, "the judge failed");
      if (choice.step === "judgement" && isFallbackEligibleJudgementError(error)) {
        const chatFallback = await fallbackToChat(brief, keyed, reason, prepareStarted);
        if (chatFallback) {
          return chatFallback;
        }
      }
      return { ok: false, reason, latencyMs: now() - prepareStarted };
    }
    // Dispatch parts concurrently, yielding a turn between dispatches so
    // per-part request building, validation, and JSON serialization never
    // coalesce into a single long synchronous block across 8+ parts.
    const pending: Array<Promise<{ part: JudgePart; run: JudgePartRun }>> = [];
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) {
        await yieldEventLoop();
      }
      const part = parts[index];
      pending.push(judgePart(ctx, choice, brief, part, situation, prepared).then((run) => ({ part, run })));
    }
    const runs = await Promise.all(pending);
    const failed = runs.filter(({ run }) => !run.ok);
    // When every part of an automatic judgement group fails with a fallback-eligible
    // error (all decision models failed or timed out), fail over to the chat ranker.
    if (
      failed.length === runs.length &&
      choice.step === "judgement" &&
      failed.some(({ run }) => !run.ok && run.fallbackEligible)
    ) {
      const mergedFailure = mergePartRuns(runs);
      const failureReason = mergedFailure.ok ? "the judge failed" : mergedFailure.reason;
      const chatFallback = await fallbackToChat(brief, keyed, failureReason, prepareStarted);
      if (chatFallback) {
        return chatFallback;
      }
      return mergedFailure;
    }
    // A group that failed whole is the search's to report (`failedGroups`);
    // a part lost while others answered is logged here, where it is dropped.
    if (failed.length > 0 && failed.length < runs.length) {
      const reasons = new Set(failed.map(({ run }) => (run.ok ? "" : run.reason)));
      log({ group, parts: runs.length, failedParts: failed.length, reason: [...reasons].join("; ") });
    }
    return mergePartRuns(runs);
  };
}
