/**
 * What a person reads when their connection refuses a model, or doesn't list it: the connection and the model by name,
 * in one sentence short enough for a notice. "Yet" only for a model in the current catalogue, which a connection may
 * still get; a retired one never comes.
 */

import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import { curatedRowsForProvider } from "../catalog/curated-models.js";

/** The sentence, or undefined for a model the catalogue does not hold (its name is all anyone knows of it). */
export function currentModelNotOfferedText(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  const row = provider && model ? curatedRowsForProvider(provider).find((entry) => entry.id === model) : undefined;
  return row ? `${connectionSubject(provider)} doesn't offer ${row.name} yet.` : undefined;
}

/** `currentModelNotOfferedText`, naming a model the catalogue does not hold by its id. */
export function modelNotOfferedText(provider: string, model: string): string {
  return currentModelNotOfferedText(provider, model) ?? `${connectionSubject(provider)} doesn't offer ${model}.`;
}

function connectionSubject(provider: string | undefined): string {
  const label = providerConsumerLabel(provider);
  return /\b(?:subscription|plan)$/iu.test(label) ? `Your ${label}` : `Your ${label} connection`;
}
