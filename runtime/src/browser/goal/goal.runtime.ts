/**
 * The I/O half of the goal loop: the decision model it asks, the one log line.
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when an act
 * carries a goal (runtime/AGENTS.md, lazy loading).
 *
 * Only a decision model answers: the chat route's probabilities are not
 * calibrated, so with none connected the loop refuses and points to `steps`
 * (Frank's ruling, 2026-11-13). The model is chosen under the same routing
 * scope as browser locate and pinned for the whole call, because the
 * thresholds were tuned against one model.
 */

import { answerWithin } from "../../agents/routing/helper-chat.runtime.js";
import { judgementPin } from "../../agents/routing/helper-model.js";
import { createHelperModelChooser } from "../../agents/routing/helper-model.runtime.js";
import { BROWSER_LOCATE_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { fitsJudgeBudget } from "../../judge/budget.js";
import { judge } from "../../judge/service.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import type { LocateContext } from "../locate/locate.runtime.js";
import type { GoalDeps, GoalOutcome } from "./loop.js";

/** Each request's deadline: Jev answered in 0.3 s at p50 and 0.4 s at p95 in the benchmark. */
export const GOAL_JUDGEMENT_DEADLINE_MS = 5000;

const USE_STEPS =
  "Use act with steps instead: it names each element in words and needs no decision model to press a label it can match exactly.";

export type GoalJudge = { model: string; ask: GoalDeps["ask"]; fits: GoalDeps["fits"] } | { refused: string };

/** The decision model for one goal call, or why there is none. */
export function openGoalJudge(ctx: LocateContext | null): GoalJudge {
  if (!ctx) {
    return { refused: `No decision model is connected here. ${USE_STEPS}` };
  }
  if (ctx.jailed) {
    return { refused: `A sandboxed agent's pages never go to a decision model. ${USE_STEPS}` };
  }
  const chooser = createHelperModelChooser(ctx, {
    scope: BROWSER_LOCATE_ROUTING_SCOPE,
    label: "browser goal",
    judgement: true,
  });
  const choice = chooser.choose();
  if (!choice) {
    return { refused: `${chooser.noModelReason() ?? "No decision model is connected."} ${USE_STEPS}` };
  }
  if (choice.kind !== "judgement") {
    return {
      refused: `The model chosen for browser tasks is a chat model, whose probabilities are not calibrated. ${USE_STEPS}`,
    };
  }
  const pin = judgementPin(choice);
  const model = pin.model;
  const family = curatedTokenizerFamily(choice.provider, choice.model);
  return {
    model,
    fits: (request) => fitsJudgeBudget(request, family),
    ask: (request) =>
      answerWithin(
        judge({
          state: request.state,
          questions: request.questions,
          ...pin,
          cfg: ctx.config,
          agentDir: ctx.agentDir,
          deadlineMs: GOAL_JUDGEMENT_DEADLINE_MS,
        }),
        GOAL_JUDGEMENT_DEADLINE_MS + 500,
        "the goal loop",
      ),
  };
}

const log = getTaggedLogger("browser");

/** Counts and timings only: never the goal, the values or anything from the page. */
export function logGoal(ctx: LocateContext | null, outcome: GoalOutcome, model: string | undefined): void {
  log.info({
    evt: "browser-goal",
    session: ctx?.sessionKey,
    stop: outcome.stop,
    model,
    rounds: outcome.rounds,
    calls: outcome.calls,
    actions: outcome.actions,
    pages: outcome.pageChanges,
    recoveries: outcome.recoveries,
    ms: outcome.ms,
    ...(outcome.partial ? { incomplete: true } : {}),
  });
}
