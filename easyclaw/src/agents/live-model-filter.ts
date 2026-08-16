import { isCuratedModel } from "../catalog/curated-models.js";
import { resolveProviderModernModelRef } from "../plugins/provider-runtime.js";

export type ModelRef = {
  provider?: string | null;
  id?: string | null;
};

/**
 * Whether a model is a current candidate worth probing in the live suites.
 *
 * A provider plugin may answer for itself. Most do not: only ten of the
 * thirty-eight bundled providers implement `isModernModelRef`, and openai and
 * openai-codex answer through the agency-agent plugin, which is absent from a
 * plugin-less run. This used to return false whenever nobody answered, and
 * false here means SKIP -- so a live run quietly covered ten providers and
 * still reported green, because skipping a model is not failing it.
 *
 * The curated catalogue already knows which models are current and is the
 * declared single source of truth for model facts, so it answers when no
 * plugin does. Anything neither knows is still false: an id off the catalogue
 * with no provider opinion is exactly the stale ref the filter exists to skip.
 */
export function isModernModelRef(ref: ModelRef): boolean {
  const provider = ref.provider?.trim().toLowerCase() ?? "";
  const id = ref.id?.trim().toLowerCase() ?? "";
  if (!provider || !id) {
    return false;
  }

  const pluginDecision = resolveProviderModernModelRef({
    provider,
    context: {
      provider,
      modelId: id,
    },
  });
  if (typeof pluginDecision === "boolean") {
    return pluginDecision;
  }
  return isCuratedModel(provider, id);
}
