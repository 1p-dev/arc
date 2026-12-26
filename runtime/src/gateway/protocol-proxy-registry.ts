/** The models Arc knows, as the endpoint reads them: every row of the catalogue, whether an account serves it or not. */

import type { Api, Model } from "@earendil-works/pi-ai";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { getBuiltInApiProvider } from "../agents/pi-api-registry.js";
import { discoverAuthStorage, discoverModels, type DiscoveredModelRegistry } from "../agents/pi-model-discovery.js";
import { onConnectionWire } from "../agents/providers/row-wire.js";
import type { PlayerOneConfig } from "../config/config.js";

type RawRegistry = Pick<DiscoveredModelRegistry, "find" | "getAll">;

export async function loadRawRegistry(): Promise<RawRegistry> {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const credentials = discoverAuthStorage(agentDir);
  return discoverModels(credentials, agentDir, {
    apiProviderResolver: getBuiltInApiProvider,
    refreshProviderDiscovery: false,
  });
}

/** The model as its provider's connection sends it, whoever could serve it; undefined for one Arc doesn't know. */
export async function knownModel(
  provider: string,
  modelId: string,
  cfg?: PlayerOneConfig,
): Promise<Model<Api> | undefined> {
  try {
    const row = (await loadRawRegistry()).find(provider, modelId) as Model<Api> | null;
    return row?.provider === provider && row.id === modelId ? onConnectionWire(row, cfg) : undefined;
  } catch {
    return undefined;
  }
}
