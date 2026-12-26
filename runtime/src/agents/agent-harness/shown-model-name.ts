/** The name a person reads for a `provider/model` ref: the harness's own name for its models, else the catalogue's. */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { harnessOwnModelOf } from "../../canon/harnesses/own-models.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";

/** A model neither of them knows keeps its ref, which still says exactly which one is meant. */
export function shownModelName(model: { bare: string; provider: string; modelId: string }): string {
  const definition = harnessDefinitionOf(model.provider);
  const own = definition && harnessOwnModelOf(definition, model.modelId);
  return (
    own?.name ?? curatedRowsForProvider(model.provider).find((row) => row.id === model.modelId)?.name ?? model.bare
  );
}
