/**
 * The models tool's recommend action: an agent asked to find a model for a
 * piece of work gets the decision model's answer, a model and an effort with
 * the top options' probabilities, from the same inputs Auto reads (the
 * eligible models once each, the accounts and the routing table). It only
 * recommends; switching stays the operator's call.
 *
 * With no decision model connected, or when it fails, the calling agent's own
 * model is the fallback: the answer carries the same compact list, accounts
 * and routing, and the agent recommends from them itself. That is the chat
 * model fallback without a second model call. Auto itself needs a decision
 * model, since a chat model on every new chat costs more than the choice saves
 * (Frank, 2026-11-09).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { judge as judgeFn, resolveJudgementTarget as targetFn } from "../../judge/service.js";
import { choiceText } from "./blocks.js";
import type { AutoModelChoice } from "./candidates.js";
import { chooseAutoModel, type RankedOption } from "./choose.js";
import type { AutoModelInputs } from "./run.js";

const NOTE =
  "A recommendation only: switch only when the operator asks (models action=switch for this chat; routing for agents and rules).";

export interface RecommendDeps {
  judge: typeof judgeFn;
  target: typeof targetFn;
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

/** The list for the calling agent to choose from itself, when the decision model cannot answer. */
function forTheAgent(inputs: AutoModelInputs, reason: string) {
  return {
    status: "ok",
    decisionModel: null,
    reason,
    models: inputs.choices.map((choice) => ({ ...named(choice), summary: choiceText(choice) })),
    accounts: inputs.accounts,
    routing: inputs.routing,
    note: `Recommend from these yourself: weigh what the work needs against cost and the operator's routing, and say which model and effort and why. ${NOTE}`,
  };
}

export async function recommendModel(
  params: { cfg: PlayerOneConfig; agentDir?: string; work: string },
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
  const target = deps.target({ cfg: params.cfg, ...(params.agentDir ? { agentDir: params.agentDir } : {}) });
  if (!target) {
    return forTheAgent(inputs, "No decision model is connected.");
  }
  const outcome = await chooseAutoModel(
    { prompt: params.work, ...inputs, cfg: params.cfg, ...(params.agentDir ? { agentDir: params.agentDir } : {}) },
    { judge: deps.judge },
  );
  if (outcome.kind === "chosen") {
    const winner = inputs.choices.find((choice) => choice.key === outcome.key);
    return {
      status: "ok",
      decisionModel: outcome.decidedBy,
      recommendation: {
        model: `${outcome.provider}/${outcome.model}`,
        ...(winner ? { name: winner.name } : {}),
        ...(outcome.thinking ? { effort: outcome.thinking } : {}),
        probability: Number(outcome.probability.toFixed(2)),
      },
      ranked: rankedNamed(outcome.ranked, inputs.choices),
      note: NOTE,
    };
  }
  if (outcome.reason === "unsure") {
    return {
      status: "ok",
      decisionModel: outcome.decidedBy,
      recommendation: null,
      unsure: true,
      ranked: rankedNamed(outcome.ranked, inputs.choices),
      note: `The decision model was not sure (${outcome.detail}): the work may suit several models, or need saying more precisely. ${NOTE}`,
    };
  }
  return forTheAgent(inputs, outcome.detail ?? "The decision model could not answer.");
}
