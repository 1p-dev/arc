/**
 * The models a harness routed through Arc's endpoint can be told to use: the ones the endpoint serves, by the ids it
 * serves them by, and which of them is the harness's own model.
 *
 * Roll 120 on mai (2026-11-17): a routed Claude Code was asked for its alias `opus`, which it does not offer behind a
 * gateway, so it ran its own default (`claude-opus-4-8`), which the endpoint does not serve, and every turn failed with
 * a 404. A harness behind the endpoint must be handed ids the endpoint serves, so it never names one it does not. This
 * reads them from the endpoint's own model list (`listProtocolProxyModels`, what `/models` answers), for the provider
 * the harness's model comes from, with each row's names in the harnesses' own vocabularies from the catalogue
 * (`harnessNames`). What a harness does with them is its own settings (the acpx plugin's `harness-endpoint.ts`).
 */

import { resolveHarnessRoute } from "../../agents/harness-model.js";
import { requireProtocolProxyModelSource } from "../../agents/protocol-proxy-model-source.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { readHarnessPoolProviders } from "./providers.js";

/**
 * The session's model as `provider` and the id the endpoint serves it by: the model pinned on the session when it has
 * one (a `provider/model` ref, or a name in the harness's own vocabulary the catalogue knows), else its routing rule's
 * or the catalogue's, the order the runtime controls ask in (`manager.runtime-controls.ts`).
 */
function harnessModelRef(
  harness: string,
  cfg: PlayerOneConfig | undefined,
  pinned: string | undefined,
): { provider: string; id: string } | undefined {
  const pin = pinned?.trim();
  if (pin && !pin.includes("/")) {
    // A bare pin is read in the harness's pool: a row's id, or its name in a harness's vocabulary (`opus`).
    const provider = readHarnessPoolProviders(harness, cfg)[0];
    const row = provider
      ? curatedRowsForProvider(provider).find(
          (candidate) => candidate.id === pin || Object.values(candidate.harnessNames ?? {}).includes(pin),
        )
      : undefined;
    if (provider && row) {
      return { provider, id: row.id };
    }
  }
  const ref = pin?.includes("/") ? pin : resolveHarnessRoute(harness, cfg ? { cfg } : undefined)?.model;
  const slash = ref?.indexOf("/") ?? -1;
  return ref && slash > 0
    ? { provider: normalizeProviderId(ref.slice(0, slash)), id: ref.slice(slash + 1) }
    : undefined;
}

/**
 * The endpoint's models for the harness, and its own model when the endpoint serves it. `main` is undefined when the
 * harness has no model of Arc's choosing or the endpoint does not serve it: the caller then does not route a new
 * session, which would otherwise run on a model nobody can serve. Throws when the model list cannot be read.
 */
export async function readHarnessEndpointModels(params: {
  harness: string;
  cfg?: PlayerOneConfig;
  /** The model pinned on the session itself (its runtime options' `model`), which wins over the harness's rule. */
  pinned?: string;
  /** The endpoint's model list (`listProtocolProxyModels`); the registered source by default. */
  listServed?: (cfg?: PlayerOneConfig) => Promise<Array<{ model: { provider: string; id: string } }>>;
}): Promise<HarnessEndpointModels> {
  const own = harnessModelRef(params.harness, params.cfg, params.pinned);
  const provider = own?.provider ?? readHarnessPoolProviders(params.harness, params.cfg)[0];
  if (!provider) {
    return { served: [] };
  }
  const listed = await (params.listServed ?? requireProtocolProxyModelSource())(params.cfg);
  const rows = curatedRowsForProvider(provider);
  const ids = [
    ...new Set(
      listed.filter((entry) => normalizeProviderId(entry.model.provider) === provider).map((entry) => entry.model.id),
    ),
  ];
  const served = ids.map((id) => ({ id, names: { ...rows.find((row) => row.id === id)?.harnessNames } }));
  return {
    ...(own && ids.includes(own.id) ? { main: own.id, mainProvider: provider } : {}),
    served,
  };
}
