/**
 * Auto's question to the decision model: which model should run this chat,
 * and at what effort, given the chat's first prompt, the models listed once
 * each, the accounts that serve them and the operator's routing. One call
 * through the decision service (judge/service.ts), so Jev answers when it is
 * connected and the OpenAI or Vercel Decisions API does otherwise. It asks the
 * model and the effort, and, when the operator routes kinds of work with
 * advanced rules (work-routes.ts), which of those kinds the request is: a
 * request that clearly is one is served by that kind's route. The operator's
 * own note for Auto is said in every question.
 *
 * Auto keeps routing's own answer when the decision model fails, when nothing
 * is eligible, or when the winning model's probability is below
 * AUTO_MIN_PROBABILITY: a chat must never be held up by its own model choice.
 */

import type { ChoiceAnswer, JudgementQuestions } from "../../canon/judgement-contract.js";
import { JUDGEMENT_LIMITS } from "../../canon/judgement-contract.js";
import { clampEffortLevel, type EffortLevel, type EffortSpec } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { judge } from "../../judge/service.js";
import { modelKey } from "../model-key.js";
import { choiceCriteria } from "./blocks.js";
import type { AutoModelChoice } from "./candidates.js";
import { type AutoEffort, autoEffort } from "./effort.js";
import { NO_WORK_KIND, NO_WORK_KIND_TEXT, WORK_KIND_TEXT } from "./work-routes.js";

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
const WORK_QUESTION = "work";

/**
 * A kind of work the operator routes is matched only when the decision model
 * holds it at least this likely: as likely as not. Below it the chat is
 * chosen for as ordinary work, among its own route's models.
 */
export const AUTO_WORK_MIN_PROBABILITY = 0.5;

const WORK_INSTRUCTIONS =
  "Which kind of work is the request in `request`? Choose a kind only when the request clearly is that work; otherwise choose none.";

/**
 * The model question. Routing is context, not the answer: on mai on
 * 2026-11-09, "follow the operator's preferences in routing" made Jev pick
 * the default chain's head for every chat, a greeting included. Matching the
 * model to the work then leaned too light (GPT-6 Sol for planning a coding
 * strategy, Sonnet for a schema design), so hard work is named and given the
 * strongest model, and light models are kept for clearly quick requests.
 * A short question about Arc itself is not one: answering it means looking at
 * what this instance has (Frank, task T-c9eeaf26ec9d).
 * Measured against mai's Jev through decide, offline, before shipping.
 */
const MODEL_INSTRUCTIONS =
  "Choose the model that should run this chat, from the request in `request`. When in doubt, choose the stronger model: a model too weak for the work costs more in a poor answer than a stronger one costs in time. " +
  "Use a fast, light model only for a clearly quick, simple request: a greeting, a one-line answer, a lookup, a translation, a short message or email, a small edit. Never for a question about Arc itself (what it can do, whether it has something, how it is set up), however short: give it at least a mid-range model. " +
  "Planning, design, strategy, architecture, debugging, writing or changing code, research and anything open-ended or with several steps is hard work: give it the strongest model, the one with the highest overall and reasoning grades, or the highest coding grade for code. " +
  "Weigh what the request needs (reasoning, coding, writing, a long context, reading images). " +
  "Each model shows when it was released. Between versions of one line (the same name with a newer number), prefer the newest: it is the maker's current best of that line, and a newer model whose grades are not out yet is not weaker for it. " +
  "`routing` shows the models the operator uses and trusts, as context for this choice, not as the answer to it. " +
  "`accounts` shows cost: a model on a subscription costs nothing extra per token, whatever price its description quotes.";

/**
 * The effort question moves routing's own level for the chosen model rather
 * than replacing it (effort.ts): `low` lowers it, `medium` keeps it, `high`
 * and `max` raise it. A question about Arc itself is never `low`, however
 * short: a light answer there is a wrong one, since the model has to look at
 * what this instance has (Frank, task T-c9eeaf26ec9d). Saying it in the
 * criteria keeps it one signal, in the question that already decides effort.
 */
const EFFORT_INSTRUCTIONS =
  "How much thinking does the request in `request` need from the model that runs it, compared with ordinary work?";

const EFFORT_CRITERIA: Record<string, string> = {
  low: "Little: a greeting, a quick answer, a lookup, a translation, a short message or a small edit; never a question about Arc itself, however short.",
  medium:
    "The usual: ordinary work, and a question about Arc itself: what it can do, whether it has something, how it is set up.",
  high: "More than usual: planning, design, debugging, writing or changing code, research, or a problem with several steps.",
  max: "As much as possible: the hardest work, where getting it right matters more than time or cost.",
};

export type AutoModelOutcome =
  | {
      kind: "chosen";
      /** The choice's option id: the model's family. */
      key: string;
      provider: string;
      model: string;
      /** Optional `@profileId` payer-affinity pin carried from the matched route or narrowed Auto entry. */
      profileId?: string;
      /**
       * The level to write as the chat's own: Auto's effort, when it differs
       * from the level the run would take with none (routing's, for a model
       * the chat's own route serves). Absent when routing's level stands or
       * the model has no level to set.
       */
      thinking?: EffortLevel;
      /** How Auto's effort relates to routing's level for the model (effort.ts). */
      effort?: AutoEffort;
      probability: number;
      /** The top options with their probabilities, the winner first (at most RANKED_SHOWN). */
      ranked: RankedOption[];
      /** The decision model that answered, `provider/model`. */
      decidedBy: string;
      /** A chat model answered, through the decision service's opt-in chat fallback. */
      chat?: true;
      /** The request matched a kind of work the operator routes, and that route served it. */
      route?: { scope: string; ruleId: string };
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

/**
 * A kind of work the operator routes (work-routes.ts), and what Auto serves
 * the chat when the request is that work: the route's own model, or, for a
 * route that is an Auto pick, a choice among its models.
 */
export interface AutoWorkChoice {
  scope: string;
  ruleId: string;
  serve:
    | {
        /** The route's first model; `thinking` is the level its entry carries, `effort` the model's ladder. */
        pin: { provider: string; model: string; profileId?: string; thinking?: EffortLevel; effort?: EffortSpec };
      }
    | {
        among: readonly AutoModelChoice[];
        /** The levels the route's entries carry, by model key. */
        thinking?: Readonly<Record<string, EffortLevel>>;
        /** Optional `@profileId` payer-affinity pins carried by listed Auto entries, by bare model key. */
        profiles?: Readonly<Record<string, string | readonly string[]>>;
      };
}

export interface AutoChooseParams {
  prompt: string;
  /** The models the chat's own route lets Auto choose. */
  choices: readonly AutoModelChoice[];
  accounts: string;
  routing: string;
  /** The operator's own guidance for Auto (the routing table's `autoNote`). */
  note?: string;
  /** The operator's routes for the kinds of work the request may be. */
  workRoutes?: readonly AutoWorkChoice[];
  /** The levels the chat's own route's entries carry, by model key. */
  routeThinking?: Readonly<Record<string, EffortLevel>>;
  /** Optional `@profileId` payer-affinity pins carried by the chat's own narrowed Auto entries, by bare model key. */
  routeProfiles?: Readonly<Record<string, string | readonly string[]>>;
  /**
   * The level a run of this model would take with no level of the chat's own,
   * given the level a chain entry carries for it (canon/thinking-precedence.ts
   * below `session`). Absent, the entry's level or the model's own default
   * stands for it.
   */
  effortBaseline?: (provider: string, model: string, entry: EffortLevel | undefined) => EffortLevel;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  signal?: AbortSignal;
}

function winnerProbability(answer: ChoiceAnswer): number {
  return answer.probabilities[answer.choice] ?? 0;
}

/**
 * Auto's effort for the model it pins, and what to write as the chat's own
 * level. `serving` is the level the entry that serves the chat carries for
 * the model; `own` is the one the chat's own route carries, which is what the
 * run reads when nothing is written. They differ only when a route for a kind
 * of work serves the chat.
 */
function effortFor(
  params: AutoChooseParams,
  row: { provider: string; model: string },
  spec: EffortSpec | undefined,
  serving: EffortLevel | undefined,
  answer: ChoiceAnswer | undefined,
): { thinking?: EffortLevel; effort?: AutoEffort } {
  if (!spec) {
    return serving ? { thinking: serving } : {};
  }
  const own = params.routeThinking?.[modelKey(row.provider, row.model)];
  const levelOf = (entry: EffortLevel | undefined) =>
    clampEffortLevel(params.effortBaseline?.(row.provider, row.model, entry) ?? entry ?? spec.default, spec);
  const effort = autoEffort({ baseline: levelOf(serving), answer, spec });
  if (!effort) {
    return {};
  }
  return { ...(effort.level !== levelOf(own) ? { thinking: effort.level } : {}), effort };
}

/** The operator's note, said in every question it bears on. */
function withNote(instructions: string, note: string | undefined): string {
  return note
    ? `${instructions} The operator's own guidance for Auto, which comes before everything else here: "${note}".`
    : instructions;
}

/** Each model once, the first set's order first. */
function unionChoices(sets: ReadonlyArray<readonly AutoModelChoice[]>): AutoModelChoice[] {
  const byKey = new Map<string, AutoModelChoice>();
  for (const set of sets) {
    for (const choice of set) {
      if (!byKey.has(choice.key)) {
        byKey.set(choice.key, choice);
      }
    }
  }
  return [...byKey.values()];
}

type Pick =
  | { kind: "picked"; choice: AutoModelChoice; probability: number; ranked: RankedOption[] }
  | { kind: "unsure"; detail: string; ranked: RankedOption[] }
  | { kind: "failed"; detail: string };

/**
 * The model to pin from `among`. When the decision model was asked about more
 * models than `among` (an Auto pick for a kind of work beside the chat's own
 * choices), its probabilities are read within `among`, scaled to sum to one.
 */
function pickAmong(
  among: readonly AutoModelChoice[],
  asked: readonly AutoModelChoice[],
  answer: ChoiceAnswer | undefined,
): Pick {
  if (among.length === 1) {
    return { kind: "picked", choice: among[0], probability: 1, ranked: [{ key: among[0].key, probability: 1 }] };
  }
  if (answer?.type !== "choice") {
    return { kind: "failed", detail: "the decision model gave no model choice" };
  }
  if (!asked.some((choice) => choice.key === answer.choice)) {
    return { kind: "failed", detail: `the decision model chose an unknown option ${answer.choice}` };
  }
  let chosen: AutoModelChoice | undefined;
  let probability: number;
  let ranked: RankedOption[];
  if (among.length === asked.length) {
    chosen = among.find((choice) => choice.key === answer.choice);
    probability = winnerProbability(answer);
    ranked = rankedOf(answer);
  } else {
    const total = among.reduce((sum, choice) => sum + (answer.probabilities[choice.key] ?? 0), 0);
    if (total <= 0) {
      return { kind: "failed", detail: "the decision model gave the route's models no weight" };
    }
    ranked = among
      .map((choice) => ({ key: choice.key, probability: (answer.probabilities[choice.key] ?? 0) / total }))
      .toSorted((a, b) => b.probability - a.probability)
      .slice(0, RANKED_SHOWN);
    chosen = among.find((choice) => choice.key === ranked[0].key);
    probability = ranked[0].probability;
  }
  if (!chosen) {
    return { kind: "failed", detail: `the decision model chose an unknown option ${answer.choice}` };
  }
  if (probability < AUTO_MIN_PROBABILITY) {
    return { kind: "unsure", detail: `${chosen.key} at ${probability.toFixed(2)}`, ranked };
  }
  return { kind: "picked", choice: chosen, probability, ranked };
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
  const work = (params.workRoutes ?? []).filter((route) => "pin" in route.serve || route.serve.among.length > 0);
  // The models asked about: the chat's own, and those an Auto pick for a kind
  // of work chooses among, each once.
  const asked = unionChoices([
    choices,
    ...work.flatMap((route) => ("among" in route.serve ? [route.serve.among] : [])),
  ]).slice(0, JUDGEMENT_LIMITS.maxChoiceOptions);
  const note = params.note?.trim() || undefined;
  const questions: JudgementQuestions = {
    [EFFORT_QUESTION]: {
      type: "choice",
      instructions: withNote(EFFORT_INSTRUCTIONS, note),
      criteria: EFFORT_CRITERIA,
    },
  };
  // One eligible model needs no choosing, only its effort.
  if (asked.length > 1) {
    questions[MODEL_QUESTION] = {
      type: "choice",
      instructions: withNote(MODEL_INSTRUCTIONS, note),
      criteria: choiceCriteria(asked),
    };
  }
  if (work.length > 0) {
    questions[WORK_QUESTION] = {
      type: "choice",
      instructions: withNote(WORK_INSTRUCTIONS, note),
      criteria: {
        ...Object.fromEntries(work.map((route) => [route.scope, WORK_KIND_TEXT[route.scope] ?? route.scope])),
        [NO_WORK_KIND]: NO_WORK_KIND_TEXT,
      },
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
  const decidedBy = `${result.provider}/${result.model}`;
  const modelAnswer = result.answers[MODEL_QUESTION];
  const effortAnswer = result.answers[EFFORT_QUESTION];
  const workAnswer = result.answers[WORK_QUESTION];
  const effort = effortAnswer?.type === "choice" ? effortAnswer : undefined;
  // The request matched a kind of work the operator routes: that route serves it.
  const matched =
    workAnswer?.type === "choice" &&
    workAnswer.choice !== NO_WORK_KIND &&
    winnerProbability(workAnswer) >= AUTO_WORK_MIN_PROBABILITY
      ? work.find((route) => route.scope === workAnswer.choice)
      : undefined;
  const via = matched ? { route: { scope: matched.scope, ruleId: matched.ruleId } } : {};
  const answeredBy = { decidedBy, ...(result.chat ? { chat: true as const } : {}), latencyMs: result.latencyMs };
  if (matched && "pin" in matched.serve && workAnswer?.type === "choice") {
    const { provider, model, profileId, effort: spec } = matched.serve.pin;
    const chosenEffort = effortFor(params, { provider, model }, spec, matched.serve.pin.thinking, effort);
    const probability = winnerProbability(workAnswer);
    return {
      kind: "chosen",
      key: `${provider}/${model}`,
      provider,
      model,
      ...(profileId ? { profileId } : {}),
      ...chosenEffort,
      probability,
      ranked: [{ key: `${provider}/${model}`, probability }],
      ...via,
      ...answeredBy,
    };
  }
  const among = matched && "among" in matched.serve ? matched.serve.among : choices;
  const pick = pickAmong(among, asked, modelAnswer?.type === "choice" ? modelAnswer : undefined);
  if (pick.kind === "failed") {
    return { kind: "kept", reason: "failed", detail: pick.detail };
  }
  if (pick.kind === "unsure") {
    return { kind: "kept", reason: "unsure", detail: pick.detail, ranked: pick.ranked, decidedBy };
  }
  const row = pick.choice.rows[0];
  const servingThinking = matched && "among" in matched.serve ? matched.serve.thinking : params.routeThinking;
  const servingProfiles = matched && "among" in matched.serve ? matched.serve.profiles : params.routeProfiles;
  const fallbackProfileEntry = servingProfiles?.[modelKey(row.provider, row.id)];
  const chosenProfileId =
    row.profileId ?? (typeof fallbackProfileEntry === "string" ? fallbackProfileEntry : fallbackProfileEntry?.[0]);
  const chosenEffort = effortFor(
    params,
    { provider: row.provider, model: row.id },
    pick.choice.effort,
    servingThinking?.[modelKey(row.provider, row.id)],
    effort,
  );
  return {
    kind: "chosen",
    key: pick.choice.key,
    provider: row.provider,
    model: row.id,
    ...(chosenProfileId ? { profileId: chosenProfileId } : {}),
    ...chosenEffort,
    probability: pick.probability,
    ranked: pick.ranked,
    ...via,
    ...answeredBy,
  };
}
