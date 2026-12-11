/**
 * Which model answers a helper job: a short side call a tool makes on the
 * agent's behalf (ranking context_search results, picking the browser element
 * an agent named), so its input never reaches the agent's own conversation.
 *
 * Two routes answer the same question. A decision model (Jev) answers typed
 * questions with probabilities through the judge service; a chat model answers
 * one plain prompt with JSON. The order is the operator's (2026-09-25, first
 * for search ranking, then for browser locate on 2026-11-02): an Advanced
 * Routing rule for the job's scope, otherwise the connected decision model,
 * otherwise the router's fast pick, otherwise the model the turn runs on.
 *
 * Pure: the facts come in as functions, read only when the step before them
 * gave nothing. The I/O that gathers them is `helper-model.runtime.ts`.
 */

export type HelperKind = "judgement" | "chat";

/** One entry of a routed chain: a model, the level it runs at, and optional payer-affinity pin. */
export type HelperEntry = {
  provider: string;
  model: string;
  level?: string;
  profileId?: string;
  allowedProfileIds?: readonly string[];
};

/** Which step of the model choice picked the helper, for the job's log. */
export type HelperStep = "rule" | "judgement" | "fast" | "session";

export type HelperChoice = HelperEntry & {
  kind: HelperKind;
  step: HelperStep;
  /** The Advanced Routing rule that chose it, when `step` is `rule`. */
  ruleId?: string;
  /** The routed chain's further entries, which the chat route tries in order
   *  when an entry fails. Absent when the chain has one entry. */
  next?: readonly HelperEntry[];
};

/** A chain entry that failed, with why, for the job's log. */
export type HelperAttempt = HelperEntry & { reason: string };

type ModelRef = { provider: string; model: string };

/** A routed chain, first entry first. */
export type RoutedChain = HelperEntry & { next?: readonly HelperEntry[] };

export type HelperModelFacts = {
  /** The chain of the operator's Advanced Routing rule for the job's scope,
   *  with the rule's id, when one matched. */
  ruleModel: () => (RoutedChain & { ruleId: string }) | null;
  /** Whether the catalogue grades a model for judgement. */
  isJudgementModel: (provider: string, model: string) => boolean;
  /** A usable decision model (the judge service's own cheap check, the
   *  first row of the Decision Models list), or null. */
  judgementTarget: () => ModelRef | null;
  /** The router's `need: "fast"` chain, led by `agents.defaults.modelPicks`. */
  fastPick: () => RoutedChain | null;
  /** The model the calling turn runs on. */
  sessionModel: () => ModelRef | null;
};

function chatChoice(chain: RoutedChain, step: HelperStep, ruleId?: string): HelperChoice {
  const { next, ...entry } = chain;
  return {
    kind: "chat",
    ...entry,
    step,
    ...(ruleId ? { ruleId } : {}),
    ...(next && next.length > 0 ? { next } : {}),
  };
}

/**
 * The helper's model, and with it the route: a rule for the job's scope (a
 * decision model there runs the judgement route with it, any other model the
 * chat route); otherwise the connected decision model; otherwise the router's
 * fast pick; otherwise the model the turn runs on. The one place the choice is
 * made, and it says which step made it.
 */
export function chooseHelperModel(facts: HelperModelFacts): HelperChoice | null {
  const rule = facts.ruleModel();
  if (rule) {
    return facts.isJudgementModel(rule.provider, rule.model)
      ? { kind: "judgement", provider: rule.provider, model: rule.model, step: "rule", ruleId: rule.ruleId }
      : chatChoice(rule, "rule", rule.ruleId);
  }
  const judgement = facts.judgementTarget();
  if (judgement) {
    return { kind: "judgement", provider: judgement.provider, model: judgement.model, step: "judgement" };
  }
  const fast = facts.fastPick();
  if (fast) {
    return chatChoice(fast, "fast");
  }
  const session = facts.sessionModel();
  return session ? { kind: "chat", provider: session.provider, model: session.model, step: "session" } : null;
}

/**
 * What a helper's decision-model call pins: the choice's model, and whether the
 * Decision Models list picked it by itself (`step: "judgement"`) rather than an
 * operator rule for the job's scope. The judge chooses the account of the
 * list's pick as an automatic call's, so a key kept out of decisions never
 * serves it (routing experience; Frank, 2026-11-14: no automatic part uses a
 * non-routable model by its own choice).
 */
export function judgementPin(choice: Pick<HelperChoice, "provider" | "model" | "step">): {
  model: string;
  automatic: boolean;
} {
  return { model: `${choice.provider}/${choice.model}`, automatic: choice.step === "judgement" };
}

/** An entry as a log line and a failure reason name it:
 *  `provider/model`, with `[level]` when it has one. */
export function helperEntryName(entry: HelperEntry): string {
  return `${entry.provider}/${entry.model}${entry.level ? `[${entry.level}]` : ""}`;
}

/**
 * A chat route's token budget for an entry: twice the room when the entry
 * runs at a thinking level, so the answer still fits after the thinking
 * (#841). `off` and `none` do not think.
 */
export function chatBudgetForLevel(base: number, level: string | undefined): number {
  return level && level !== "off" && level !== "none" ? base * 2 : base;
}
