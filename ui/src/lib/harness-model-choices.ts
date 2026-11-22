import type { HarnessSettingChoices } from "@/lib/harness-agent-features";
import type { ModelChoice } from "@/monitors/hooks";
import { displayModelName } from "@/components/modelProviders";

/** The models an account offers a harness agent, as `provider/model` refs; none until the page has been told. */
export function offeredRefs(account: "arc" | "own", choices: HarnessSettingChoices | null): string[] {
  if (!choices) return [];
  return account === "arc" ? choices.models.arc : choices.models.own;
}

/**
 * A `provider/model` ref as the row the model picker draws: the connected-models row when the catalogue has one, else
 * a minimal row named from the id, so a model the account offers that this installation's catalogue has not caught up
 * with is still shown and choosable.
 */
export function modelChoiceOf(ref: string, catalogue: readonly ModelChoice[]): ModelChoice {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash) : "";
  const id = slash > 0 ? ref.slice(slash + 1) : ref;
  const listed = catalogue.find((model) => model.id === id && model.provider === provider);
  return listed ?? { id, name: displayModelName({ id }), provider };
}
