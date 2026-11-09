/**
 * The judgment contract: what a caller may ASK a judgment model and what it
 * gets BACK, independent of which vendor answers.
 *
 * A judgment model takes a bundle of evidence (`state`) and a named map of
 * narrow typed questions, and returns typed answers with probabilities. It
 * generates no text and calls no tools. Three primitives, and only three:
 *
 *   choice  which ONE of the described options fits       -> option + distribution
 *   score   where this sits on an ordered, described scale -> expected level + distribution
 *   noul    is this one statement true                     -> probability of yes
 *
 * One owner, because three parties must agree on it and none of them is the
 * vendor: the `decide` agent tool, the Flowdown judge verb, and every provider
 * adapter under src/judge. TypeSafe's Jev is the first backend and this shape
 * follows its primitives closely, but the wire format is the ADAPTER's -- no
 * endpoint, header or vendor field name appears here. A second vendor is a
 * second adapter that translates to and from this contract, and nothing a
 * customer wrote (a flow, a skill, a watcher prompt) changes.
 *
 * Every result names the `provider` and `model` that produced it. A threshold
 * is calibrated against one model; carrying the pair is what stops a number
 * tuned on one backend being silently applied to another.
 *
 * The role id `judgement` keeps the British spelling by operator ruling
 * (2026-09-17); this file is named for it.
 */

export const JUDGEMENT_PRIMITIVES = ["choice", "score", "noul"] as const;
export type JudgementPrimitive = (typeof JUDGEMENT_PRIMITIVES)[number];

/**
 * Instructions and criteria are prose, or structured JSON when definitions,
 * exclusions or examples make a boundary clearer than one sentence can.
 */
export type JudgementDescription = string | { [key: string]: unknown } | unknown[];

/** The evidence. Text, a named object, or an ordered sequence such as a thread. */
export type JudgementState = string | { [key: string]: unknown } | unknown[];

export interface ChoiceQuestion {
  type: "choice";
  instructions: JudgementDescription;
  /** Option id -> what that option means. The id is what the answer returns. */
  criteria: Record<string, JudgementDescription | null>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: JudgementDescription;
  /** Ordered levels, lowest first. Each must stand on its own: a model may judge them separately. */
  criteria: JudgementDescription[];
}

export interface NoulQuestion {
  type: "noul";
  instructions: JudgementDescription;
  criteria?: { true?: JudgementDescription; false?: JudgementDescription };
}

export type JudgementQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion;
/** Question id -> question. Ids are the caller's; they are never shown to the model. */
export type JudgementQuestions = Record<string, JudgementQuestion>;

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  /** Sums to one across the options. */
  probabilities: Record<string, number>;
  /** How concentrated the distribution is. NOT a probability of being correct. */
  confidence: number;
}

export interface ScoreAnswer {
  type: "score";
  /** Probability-weighted level index: 1.2 on a 0-2 rubric is "mostly level 1", not 120%. */
  score: number;
  probabilities: Record<string, number>;
  legend?: Record<string, string>;
  confidence: number;
}

export interface NoulAnswer {
  type: "noul";
  /** Probability of yes. 0.5 means the model cannot tell, not "half true". */
  noul: number;
}

export type JudgementAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

export interface JudgementResult {
  provider: string;
  model: string;
  answers: Record<string, JudgementAnswer>;
  usage?: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  /**
   * A chat model answered, through the decision service's opt-in chat
   * fallback (judge/chat-fallback.runtime.ts), because no decision model
   * could. It names one answer per question, so the probabilities are all on
   * that answer and not calibrated.
   */
  chat?: true;
  /**
   * The request was too large for one call and was asked in parts
   * (judge/split.ts): how many, and how many failed. A failed part costs only
   * what it held, such as a slice of a choice's options.
   */
  parts?: { total: number; failed: number };
}

/**
 * Limits every backend is held to. The option and level bounds are TypeSafe's
 * documented ones (255 options, 2-10 levels) and are sane for any vendor; the
 * question cap is ours, so one runaway tool call cannot fan out without bound.
 */
export const JUDGEMENT_LIMITS = {
  maxQuestions: 100,
  maxChoiceOptions: 255,
  minChoiceOptions: 2,
  minScoreLevels: 2,
  maxScoreLevels: 10,
} as const;

export function isJudgementPrimitive(value: unknown): value is JudgementPrimitive {
  return typeof value === "string" && (JUDGEMENT_PRIMITIVES as readonly string[]).includes(value);
}

function isDescription(value: unknown): value is JudgementDescription {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check a request against the contract. Returns one located message per
 * problem, empty when the request is well formed. Runs before any network
 * call, so a malformed question costs the caller nothing and names itself.
 */
export function validateJudgementRequest(state: unknown, questions: unknown): string[] {
  const problems: string[] = [];
  const stateOk =
    (typeof state === "string" && state.trim().length > 0) || (typeof state === "object" && state !== null);
  if (!stateOk) {
    problems.push("state: give the evidence to judge, as text, an object of named fields, or an array");
  }
  if (!isPlainObject(questions)) {
    problems.push("questions: give an object mapping your own question ids to questions");
    return problems;
  }
  const ids = Object.keys(questions);
  if (ids.length === 0) {
    problems.push("questions: ask at least one question");
  }
  if (ids.length > JUDGEMENT_LIMITS.maxQuestions) {
    problems.push(`questions: at most ${JUDGEMENT_LIMITS.maxQuestions} per call, got ${ids.length}`);
  }
  for (const id of ids) {
    const q = questions[id];
    if (!isPlainObject(q)) {
      problems.push(`questions.${id}: must be an object with type and instructions`);
      continue;
    }
    if (!isJudgementPrimitive(q.type)) {
      problems.push(`questions.${id}.type: must be one of ${JUDGEMENT_PRIMITIVES.join(", ")}`);
      continue;
    }
    if (!isDescription(q.instructions)) {
      problems.push(`questions.${id}.instructions: say what to judge`);
    }
    if (q.type === "choice") {
      if (!isPlainObject(q.criteria)) {
        problems.push(`questions.${id}.criteria: a choice needs an object of option id -> what that option means`);
        continue;
      }
      const options = Object.keys(q.criteria).length;
      if (options < JUDGEMENT_LIMITS.minChoiceOptions || options > JUDGEMENT_LIMITS.maxChoiceOptions) {
        problems.push(
          `questions.${id}.criteria: a choice takes ${JUDGEMENT_LIMITS.minChoiceOptions}-${JUDGEMENT_LIMITS.maxChoiceOptions} options, got ${options}`,
        );
      }
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria)) {
        problems.push(`questions.${id}.criteria: a score needs an ordered array of level descriptions, lowest first`);
        continue;
      }
      const levels = q.criteria.length;
      if (levels < JUDGEMENT_LIMITS.minScoreLevels || levels > JUDGEMENT_LIMITS.maxScoreLevels) {
        problems.push(
          `questions.${id}.criteria: a score takes ${JUDGEMENT_LIMITS.minScoreLevels}-${JUDGEMENT_LIMITS.maxScoreLevels} levels, got ${levels}`,
        );
      }
      if (!q.criteria.every(isDescription)) {
        problems.push(`questions.${id}.criteria: every level needs a description that stands on its own`);
      }
    } else if (q.criteria !== undefined && !isPlainObject(q.criteria)) {
      problems.push(`questions.${id}.criteria: a noul takes an optional object with "true" and "false" descriptions`);
    }
  }
  return problems;
}
