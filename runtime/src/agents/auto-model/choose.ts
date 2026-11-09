/**
 * Auto's question to the decision model: which model should run this chat,
 * and at what effort, given the chat's first prompt, the models listed once
 * each, the accounts that serve them and the operator's routing. One call,
 * two questions, through the decision service (judge/service.ts), so Jev
 * answers when it is connected and the OpenAI or Vercel Decisions API does
 * otherwise.
 *
 * Auto keeps routing's own answer when the decision model fails, when nothing
 * is eligible, or when the winning model's probability is below
 * AUTO_MIN_PROBABILITY: a chat must never be held up by its own model choice.
 */

import type { ChoiceAnswer, JudgementQuestions } from "../../canon/judgement-contract.js";
import { JUDGEMENT_LIMITS } from "../../canon/judgement-contract.js";
import { clampEffortLevel, type EffortLevel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { judge } from "../../judge/service.js";
import { choiceCriteria } from "./blocks.js";
import type { AutoModelChoice } from "./candidates.js";

/** The first prompt is cut to this before it is sent: enough to tell what the work is, and a small, cheap call. */
export const AUTO_PROMPT_MAX_CHARS = 12_000;

/**
 * Below this probability for the winning model, Auto keeps routing's answer.
 * A starting value, to be tuned by testing (private-repo
 * 1p/tasks/auto-model-tool.md); every choice logs its probability for that.
 */
export const AUTO_MIN_PROBABILITY = 0.3;

/** The whole decision, retries included. A first turn waits on it, so it is short. */
export const AUTO_DEADLINE_MS = 5_000;

const MODEL_QUESTION = "model";
const EFFORT_QUESTION = "effort";

/**
 * The model question. Routing is context, not the answer: on mai on
 * 2026-11-09, "follow the operator's preferences in routing" made Jev pick
 * the default chain's head for every chat, a greeting included. Matching the
 * model to the work then leaned too light (GPT-6 Sol for planning a coding
 * strategy, Sonnet for a schema design), so hard work is named and given the
 * strongest model, and light models are kept for clearly quick requests.
 * Measured against mai's Jev through decide, offline, before shipping.
 */
const MODEL_INSTRUCTIONS =
  "Choose the model that should run this chat, from the request in `request`. When in doubt, choose the stronger model: a model too weak for the work costs more in a poor answer than a stronger one costs in time. " +
  "Use a fast, light model only for a clearly quick, simple request: a greeting, a one-line answer, a lookup, a translation, a short message or email, a small edit. " +
  "Planning, design, strategy, architecture, debugging, writing or changing code, research and anything open-ended or with several steps is hard work: give it the strongest model, the one with the highest overall and reasoning grades, or the highest coding grade for code. " +
  "Weigh what the request needs (reasoning, coding, writing, a long context, reading images). " +
  "`routing` shows the models the operator uses and trusts, as context for this choice, not as the answer to it. " +
  "`accounts` shows cost: a model on a subscription costs nothing extra per token.";

const EFFORT_INSTRUCTIONS = "How much thinking does the request in `request` need from the model that runs it?";

const EFFORT_CRITERIA: Record<string, string> = {
  low: "Little: a quick answer, a lookup, a small edit or ordinary conversation.",
  medium: "Some: everyday work with a few steps.",
  high: "A lot: multi-step reasoning, a tricky problem, careful writing or planning.",
  max: "As much as possible: the hardest work, where getting it right matters more than time or cost.",
};

export type AutoModelOutcome =
  | {
      kind: "chosen";
      /** The choice's option id: the model's family. */
      key: string;
      provider: string;
      model: string;
      /** Clamped to the chosen row's levels; absent when the model has no level to set. */
      thinking?: EffortLevel;
      probability: number;
      /** The top options with their probabilities, the winner first (at most RANKED_SHOWN). */
      ranked: RankedOption[];
      /** The decision model that answered, `provider/model`. */
      decidedBy: string;
      /** A chat model answered, through the decision service's opt-in chat fallback. */
      chat?: true;
      latencyMs: number;
    }
  | { kind: "kept"; reason: "unsure"; detail: string; ranked: RankedOption[]; decidedBy: string }
  | { kind: "kept"; reason: "no-models" | "failed"; detail?: string };

/** One option the decision model weighed, by its option id. */
export interface RankedOption {
  key: string;
  probability: number;
}

/** How many of the decision model's top options an outcome carries. */
const RANKED_SHOWN = 3;

function rankedOf(answer: ChoiceAnswer): RankedOption[] {
  return Object.entries(answer.probabilities)
    .map(([key, probability]) => ({ key, probability }))
    .toSorted((a, b) => b.probability - a.probability)
    .slice(0, RANKED_SHOWN);
}

export interface AutoChooseParams {
  prompt: string;
  choices: readonly AutoModelChoice[];
  accounts: string;
  routing: string;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  signal?: AbortSignal;
}

function winnerProbability(answer: ChoiceAnswer): number {
  return answer.probabilities[answer.choice] ?? 0;
}

/** The answer's level on the chosen model's own ladder; none for a model with a single, fixed level. */
function effortFor(choice: AutoModelChoice, answer: ChoiceAnswer | undefined): EffortLevel | undefined {
  if (!answer || choice.effort.levels.length < 2) {
    return undefined;
  }
  return clampEffortLevel(answer.choice as EffortLevel, choice.effort);
}

/** Ask the decision model, and turn its answer into the row to pin, or into the reason to keep routing's. */
export async function chooseAutoModel(
  params: AutoChooseParams,
  deps: { judge: typeof judge },
): Promise<AutoModelOutcome> {
  const choices = params.choices.slice(0, JUDGEMENT_LIMITS.maxChoiceOptions);
  if (choices.length === 0) {
    return { kind: "kept", reason: "no-models" };
  }
  const questions: JudgementQuestions = {
    [EFFORT_QUESTION]: { type: "choice", instructions: EFFORT_INSTRUCTIONS, criteria: EFFORT_CRITERIA },
  };
  // One eligible model needs no choosing, only its effort.
  if (choices.length > 1) {
    questions[MODEL_QUESTION] = {
      type: "choice",
      instructions: MODEL_INSTRUCTIONS,
      criteria: choiceCriteria(choices),
    };
  }
  let result: Awaited<ReturnType<typeof judge>>;
  try {
    result = await deps.judge({
      state: {
        request: params.prompt.slice(0, AUTO_PROMPT_MAX_CHARS),
        accounts: params.accounts,
        routing: params.routing,
      },
      questions,
      ...(params.cfg ? { cfg: params.cfg } : {}),
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      deadlineMs: AUTO_DEADLINE_MS,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  } catch (error) {
    return { kind: "kept", reason: "failed", detail: error instanceof Error ? error.message : String(error) };
  }
  const modelAnswer = result.answers[MODEL_QUESTION];
  const effortAnswer = result.answers[EFFORT_QUESTION];
  const effort = effortAnswer?.type === "choice" ? effortAnswer : undefined;
  let chosen: AutoModelChoice | undefined;
  let probability = 1;
  let ranked: RankedOption[];
  if (choices.length === 1) {
    chosen = choices[0];
    ranked = [{ key: chosen.key, probability: 1 }];
  } else {
    if (modelAnswer?.type !== "choice") {
      return { kind: "kept", reason: "failed", detail: "the decision model gave no model choice" };
    }
    probability = winnerProbability(modelAnswer);
    ranked = rankedOf(modelAnswer);
    chosen = choices.find((choice) => choice.key === modelAnswer.choice);
    if (!chosen) {
      return {
        kind: "kept",
        reason: "failed",
        detail: `the decision model chose an unknown option ${modelAnswer.choice}`,
      };
    }
    if (probability < AUTO_MIN_PROBABILITY) {
      return {
        kind: "kept",
        reason: "unsure",
        detail: `${chosen.key} at ${probability.toFixed(2)}`,
        ranked,
        decidedBy: `${result.provider}/${result.model}`,
      };
    }
  }
  const row = chosen.rows[0];
  const thinking = effortFor(chosen, effort);
  return {
    kind: "chosen",
    key: chosen.key,
    provider: row.provider,
    model: row.id,
    ...(thinking ? { thinking } : {}),
    probability,
    ranked,
    decidedBy: `${result.provider}/${result.model}`,
    ...(result.chat ? { chat: true as const } : {}),
    latencyMs: result.latencyMs,
  };
}
