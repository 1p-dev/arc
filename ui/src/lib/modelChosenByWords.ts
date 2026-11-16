/**
 * The chat's model chip's words for what chose the model
 * (lib/modelChosenBy.ts holds the answers the runtime sends).
 */
import { matchScenario } from "@/components/settings/routing-scenarios";
import type { RoutingPredicate } from "@/gateway/routing";
import type { ModelChosenBy } from "@/lib/modelChosenBy";

/** A rule's name as Advanced Routing heads it: its scenario's name, else its conditions in words. */
export function chosenRuleName(when: RoutingPredicate[], ruleId: string): string {
  const scenario = matchScenario(when);
  if (scenario) return scenario.label;
  const words = when
    .map((pred) => `${pred.provider} is ${Array.isArray(pred.value) ? pred.value.join(", ") : pred.value}`)
    .join(", ");
  return words || ruleId;
}

/** The chip's few words, beside the model and its effort. */
export function chosenByChipWords(chosen: ModelChosenBy): string {
  switch (chosen.by) {
    case "you":
      return "Your pick";
    case "agent":
      return "Agent's pick";
    case "auto":
      return chosen.route ? `Auto (route: ${chosen.route})` : "Auto";
    case "plan":
      return "On your plan";
    case "rule":
      return `Rule: ${chosenRuleName(chosen.when, chosen.ruleId)}`;
    case "agent-models":
      return "Agent's models";
    case "default-order":
      return "Default order";
    case "chat-route":
      return "This chat's route";
    case "fallback":
      return "After a fallback";
  }
}

/** The chip's tooltip: what chose the model, in a sentence naming it. */
export function chosenBySentence(chosen: ModelChosenBy, modelLabel: string): string {
  switch (chosen.by) {
    case "you":
      return `You picked ${modelLabel} for this chat.`;
    case "agent":
      return `The agent switched this chat to ${modelLabel}.`;
    case "auto":
      return `Auto chose ${modelLabel}${chosen.route ? ` (route: ${chosen.route})` : ""}.`;
    case "plan":
      return `Picked as ${chosen.from}, and running on your plan, which serves the same model.`;
    case "rule":
      return `The rule ${chosenRuleName(chosen.when, chosen.ruleId)} in Advanced Routing gives this chat ${modelLabel}.`;
    case "agent-models":
      return `This agent's own models give this chat ${modelLabel}.`;
    case "default-order":
      return `The default order gives this chat ${modelLabel}.`;
    case "chat-route":
      return `A route set for this chat gives it ${modelLabel}.`;
    case "fallback":
      return `${chosen.from} failed, so this chat moved to ${modelLabel} and stays on it until you pick another.`;
  }
}
