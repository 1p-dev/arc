import { BUNDLED_PLUGIN_METADATA } from "../../plugins/bundled-plugin-metadata.js";
import type { ProviderRouterCapabilities } from "./router-provider.types.js";

/**
 * The config overlay's half of router discovery (T-1207 step 4): what a bundled provider's manifest declares, read from
 * the bundled manifests alone (no config, no plugin load), because the overlay runs while the config itself is being
 * read. Everything that runs after config asks the loaded plugin registry instead (`router-discovery.ts`). A named
 * instance (a second router stored as `<name>` with the router's type) counts through its stored type.
 */

type RouterRecord = { id: string; type?: string };

function normalize(id: string | undefined): string {
  return id?.trim().toLowerCase() ?? "";
}

function bundledRouterFlags(provider: string): ProviderRouterCapabilities | undefined {
  const target = normalize(provider);
  if (!target) {
    return undefined;
  }
  for (const entry of BUNDLED_PLUGIN_METADATA) {
    for (const [providerId, caps] of Object.entries(entry.manifest.providerRouter ?? {})) {
      if (normalize(providerId) === target) {
        return caps;
      }
    }
  }
  return undefined;
}

/** The record's own id, then its stored type when that differs (a named instance). */
function candidates(rec: RouterRecord): string[] {
  const id = normalize(rec.id);
  const type = normalize(rec.type);
  return type && type !== id ? [id, type] : [id];
}

function declares(rec: RouterRecord, flag: keyof ProviderRouterCapabilities): boolean {
  return candidates(rec).some((provider) => bundledRouterFlags(provider)?.[flag] === true);
}

/**
 * A bundled router whose plugin maps its `/v1/models` rows (`providerRouter.<id>.enrichDiscoveredModels`): its stored
 * address wins over a lagging config block.
 */
export function bundledProviderDeclaresRouterDiscovery(rec: RouterRecord): boolean {
  return declares(rec, "enrichDiscoveredModels");
}

/**
 * A bundled router whose plugin resolves wire base URLs from its stored address (`providerRouter.<id>.wireBaseUrls`):
 * its stored address in providers.db wins over a lagging config block (covers both full and trial Player One routers
 * as well as CLIProxyAPI without naming provider ids).
 */
export function bundledProviderDeclaresRouterWireBaseUrls(rec: RouterRecord): boolean {
  return declares(rec, "wireBaseUrls");
}
