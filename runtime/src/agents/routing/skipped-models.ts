/**
 * What the router says about the models of an order it skips because the catalogue does not hold them. The catalogue
 * shows a curated row only while its provider has credentials, so a miss has two causes the operator fixes
 * differently: the provider is not connected (connect it), or the model is not in the catalogue at all (a stale or
 * mistyped entry). One line per order, naming each model and its cause, so the log tells them apart.
 */

export type SkippedModelCause = "provider_not_connected" | "not_in_catalogue";

export interface SkippedModel {
  key: string;
  cause: SkippedModelCause;
}

/**
 * The cause of a catalogue miss. `connectedProviders` empty or absent means no connection data, which reads as
 * "not in catalogue" as it always did, so a missing set never blames a provider.
 */
export function skippedModelCause(
  provider: string,
  connectedProviders: ReadonlySet<string> | undefined,
): SkippedModelCause {
  return connectedProviders && connectedProviders.size > 0 && !connectedProviders.has(provider)
    ? "provider_not_connected"
    : "not_in_catalogue";
}

const CAUSE_TEXT: Record<SkippedModelCause, string> = {
  provider_not_connected: "provider not connected",
  not_in_catalogue: "not in catalogue",
};

/** The one announcement for an order's skipped models, or undefined when none were skipped. */
export function skippedModelsProblem(skipped: readonly SkippedModel[]): string | undefined {
  if (skipped.length === 0) {
    return undefined;
  }
  const list = skipped.map((entry) => `${entry.key} (${CAUSE_TEXT[entry.cause]})`).join(", ");
  return `skipping ${skipped.length} ${skipped.length === 1 ? "model" : "models"}: ${list}`;
}
