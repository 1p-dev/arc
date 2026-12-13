import { curatedProviderFileId } from "../../catalog/curated-models.js";
import { BUNDLED_PLUGIN_METADATA } from "../../plugins/bundled-plugin-metadata.js";
import type { OperatorExtension } from "../../plugins/operator-extensions/load.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import { normalizeProviderId } from "../provider-id.js";
import type { ProviderRouterCapabilities } from "./router-provider.types.js";

/**
 * The config-free/boot-safe half of router discovery (T-1207): what a trusted
 * provider's manifest declares, read from root-owned operator extensions
 * (`getOperatorExtensions()`, config-free) and bundled manifests alone (no
 * config load, no plugin JS load), because the config overlay runs while the
 * config itself is being read. Everything that runs after config asks the
 * loaded plugin registry instead (`router-discovery.ts`). A named instance (a
 * second router stored as `<name>` with the router's type) counts through its
 * stored type.
 */

type RouterRecord = { id: string; type?: string };

function normalize(id: string | undefined): string {
  return normalizeProviderId(id ?? "");
}

function readCodeOperatorPackages(): readonly OperatorExtension[] {
  try {
    return getOperatorExtensions().packages.filter((pkg) => pkg.hasCode);
  } catch {
    return [];
  }
}

function operatorPackageOwnsProvider(pkg: OperatorExtension, target: string): boolean {
  return (pkg.providers ?? []).some((providerId) => normalize(providerId) === target);
}

function operatorPackageReplacesProvider(pkg: OperatorExtension, target: string): boolean {
  return (
    operatorPackageOwnsProvider(pkg, target) &&
    (pkg.providerReplaces ?? []).some((providerId) => normalize(providerId) === target)
  );
}

function trustedRouterFlags(provider: string): ProviderRouterCapabilities | undefined {
  const target = normalize(provider);
  if (!target) {
    return undefined;
  }
  const operatorPackages = readCodeOperatorPackages();
  const operatorPluginIds = new Set(operatorPackages.map((pkg) => pkg.id));
  let operatorReplaced = false;
  for (const pkg of operatorPackages) {
    if (!operatorPackageOwnsProvider(pkg, target)) {
      continue;
    }
    if (operatorPackageReplacesProvider(pkg, target)) {
      operatorReplaced = true;
    }
    for (const [providerId, caps] of Object.entries(pkg.providerRouter ?? {})) {
      if (normalize(providerId) === target) {
        return caps;
      }
    }
  }
  if (operatorReplaced) {
    return undefined;
  }
  for (const entry of BUNDLED_PLUGIN_METADATA) {
    if (operatorPluginIds.has(entry.manifest.id)) {
      continue;
    }
    const ownsTarget = (entry.manifest.providers ?? []).some((providerId) => normalize(providerId) === target);
    if (!ownsTarget) {
      continue;
    }
    for (const [providerId, caps] of Object.entries(entry.manifest.providerRouter ?? {})) {
      if (normalize(providerId) === target) {
        return caps;
      }
    }
  }
  return undefined;
}

/** The record's own id, plus its stored type only for an uncurated, unclaimed named instance. */
function candidates(rec: RouterRecord): string[] {
  const id = normalize(rec.id);
  const type = normalize(rec.type);
  return type && type !== id && curatedProviderFileId(id) === undefined && !isProviderClaimedByBundledOrOperator(id)
    ? [id, type]
    : [id];
}

function declares(rec: RouterRecord, flag: keyof ProviderRouterCapabilities): boolean {
  return candidates(rec).some((provider) => trustedRouterFlags(provider)?.[flag] === true);
}

/**
 * True when any bundled plugin manifest or code-carrying operator extension
 * declares `provider` in its `providers` list (config-free).
 */
export function isProviderClaimedByBundledOrOperator(provider: string): boolean {
  const target = normalize(provider);
  if (!target) {
    return false;
  }
  if (readCodeOperatorPackages().some((pkg) => operatorPackageOwnsProvider(pkg, target))) {
    return true;
  }
  return BUNDLED_PLUGIN_METADATA.some((entry) =>
    (entry.manifest.providers ?? []).some((providerId) => normalize(providerId) === target),
  );
}

/**
 * A bundled or operator router whose plugin maps its `/v1/models` rows
 * (`providerRouter.<id>.enrichDiscoveredModels`): its stored address wins over
 * a lagging config block.
 */
export function bundledProviderDeclaresRouterDiscovery(rec: RouterRecord): boolean {
  return declares(rec, "enrichDiscoveredModels");
}

/**
 * A bundled or operator router whose plugin resolves wire base URLs from its
 * stored address (`providerRouter.<id>.wireBaseUrls`): its stored address in
 * providers.db wins over a lagging config block without naming provider ids.
 */
export function bundledProviderDeclaresRouterWireBaseUrls(rec: RouterRecord): boolean {
  return declares(rec, "wireBaseUrls");
}

/**
 * A bundled or operator router whose plugin declares both `perKeyModels` and
 * `enrichDiscoveredModels` in its `providerRouter` manifest metadata (config-free).
 */
export function bundledProviderDeclaresPerKeyRouterDiscovery(provider: string): boolean {
  const flags = trustedRouterFlags(provider);
  return flags?.perKeyModels === true && flags?.enrichDiscoveredModels === true;
}
