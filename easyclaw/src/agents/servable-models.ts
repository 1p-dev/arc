import type { OpenClawConfig } from "../config/config.js";
import { loadModelCatalog } from "./model-catalog.js";
import {
  readOperatorDisabledProviderIds,
  readOperatorIgnoredModelKeys,
  resolveRunPrimaryRefusal,
} from "./model-selection.js";

/**
 * What the OpenAI-compatible surfaces will actually accept as a `model` (#571).
 *
 * Computed by running `resolveRunPrimaryRefusal` -- the same predicate that
 * decides whether a request is refused -- rather than by reimplementing its
 * rules. That is the point of this module: a list built from a parallel
 * understanding of "available" drifts from the behaviour the moment either side
 * changes, and a listing endpoint that disagrees with the endpoint beside it is
 * worse than no listing at all.
 *
 * THIS IS NOT `openclaw models list`. That command reports the CONFIGURED set,
 * and the two genuinely differ: on mai, `anthropic/claude-fable-5` is absent
 * from the configured list and is served on request, because a qualified
 * override is admitted for any CATALOGUE member. Verified live on 2026-08-22
 * (#562), where predicting a refusal from the configured list was wrong.
 *
 * The set reduces to catalogue members minus switched-off providers minus
 * operator-ignored models, and it is deliberately agent-independent: the
 * admission path for an explicit `provider/model` reaches the
 * `allowCatalogModelOverride` arm before any per-agent allow-list matters, so
 * naming an agent here would narrow the answer below what the surface accepts.
 */
export type ServableModel = {
  /** The `provider/model` id a caller puts in the `model` field. */
  id: string;
  provider: string;
};

export async function listServableModels(params: {
  cfg: OpenClawConfig;
}): Promise<ServableModel[]> {
  const catalog = await loadModelCatalog({ config: params.cfg });
  const disabledProviders = readOperatorDisabledProviderIds();
  const ignoredModelKeys = readOperatorIgnoredModelKeys();

  const servable: ServableModel[] = [];
  for (const entry of catalog) {
    const refusal = resolveRunPrimaryRefusal({
      cfg: params.cfg,
      provider: entry.provider,
      model: entry.id,
      disabledProviders,
      ignoredModelKeys,
      // Conservative on purpose. Both of these only ever ADMIT more, and the
      // catalogue arm below already admits every catalogue member, so passing
      // the permissive values could not change the answer for anything listed
      // here -- while passing them would tie this to one agent's allow-list.
      allowAny: false,
      allowedKeys: new Set<string>(),
      inCatalog: true,
      // The surfaces set this for an explicit `provider/model`, which is
      // exactly the shape being listed.
      allowCatalogModelOverride: true,
    });
    if (refusal === null) {
      servable.push({ id: `${entry.provider}/${entry.id}`, provider: entry.provider });
    }
  }
  return servable;
}
