/**
 * The models tool's recommend action: an agent asked to find a model for a
 * piece of work gets a model and an effort, with the top options'
 * probabilities, from the same inputs Auto reads (the eligible models once
 * each, the accounts and the routing table). It only recommends; switching
 * stays the operator's call.
 *
 * The decision service answers, with its chat fallback switched on: when no
 * decision model can, a chat model gets the same questions off-band, chosen as
 * every helper job's model is (judge/chat-fallback.runtime.ts). Auto itself
 * never opts in, since a chat model on every new chat costs more than the
 * choice saves (Frank, 2026-11-09).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { JudgeChatFallback, judge as judgeFn } from "../../judge/service.js";
import type { AutoModelChoice } from "./candidates.js";
import { chooseAutoModel, type RankedOption } from "./choose.js";
import type { AutoModelInputs } from "./run.js";

const NOTE =
  "A recommendation only: switch only when the operator asks (models action=switch for this chat; routing for agents and rules).";

export interface RecommendDeps {
  judge: typeof judgeFn;
  inputs: (cfg: PlayerOneConfig) => AutoModelInputs;
}

function named(choice: AutoModelChoice): { model: string; name: string } {
  const row = choice.rows[0];
  return { model: `${row.provider}/${row.id}`, name: choice.name };
}

function rankedNamed(ranked: readonly RankedOption[], choices: readonly AutoModelChoice[]) {
  return ranked.flatMap((option) => {
    const choice = choices.find((candidate) => candidate.key === option.key);
    return choice ? [{ ...named(choice), probability: Number(option.probability.toFixed(2)) }] : [];
  });
}

export async function recommendModel(
  params: { cfg: PlayerOneConfig; agentDir?: string; work: string; chatFallback: JudgeChatFallback },
  deps: RecommendDeps,
): Promise<Record<string, unknown>> {
  const inputs = deps.inputs(params.cfg);
  if (inputs.choices.length === 0) {
    return {
      status: "ok",
      recommendation: null,
      reason: "No connected provider offers a model that can drive agentic work.",
    };
  }
  const outcome = await chooseAutoModel(
    { prompt: params.work, ...inputs, cfg: params.cfg, ...(params.agentDir ? { agentDir: params.agentDir } : {}) },
    { judge: (request) => deps.judge({ ...request, chatFallback: params.chatFallback }) },
  );
  if (outcome.kind === "chosen") {
    const winner = inputs.choices.find((choice) => choice.key === outcome.key);
    return {
      status: "ok",
      // Who answered: the decision model, or a chat model when none could.
      answeredBy: outcome.chat ? `${outcome.decidedBy} (a chat model: no decision model answered)` : outcome.decidedBy,
      recommendation: {
        model: `${outcome.provider}/${outcome.model}`,
        ...(winner ? { name: winner.name } : {}),
        ...((outcome.thinking ?? outcome.effort?.level) ? { effort: outcome.thinking ?? outcome.effort?.level } : {}),
        ...(outcome.chat ? {} : { probability: Number(outcome.probability.toFixed(2)) }),
      },
      ...(outcome.chat ? {} : { ranked: rankedNamed(outcome.ranked, inputs.choices) }),
      note: NOTE,
    };
  }
  if (outcome.reason === "unsure") {
    return {
      status: "ok",
      answeredBy: outcome.decidedBy,
      recommendation: null,
      unsure: true,
      ranked: rankedNamed(outcome.ranked, inputs.choices),
      note: `The decision model was not sure (${outcome.detail}): the work may suit several models, or need saying more precisely. ${NOTE}`,
    };
  }
  return {
    status: "error",
    error: "recommend_failed",
    message: `No model could recommend one: ${outcome.detail ?? "the decision service did not answer"}.`,
  };
}
