import {
  type ProviderRouterCapability,
  resolveRouterManagementOwner,
  resolveRouterPluginScopeForCapability,
} from "../../plugins/providers.js";

/**
 * Router discovery, keyed on what a provider's manifest declares and never on a provider id (T-1207 step 4): providers
 * are extensions that can be swapped, so shared discovery code names none. Asked of the loaded plugin registry, the
 * same scope rule that picks which plugin's router hook runs (`resolveRouterPluginScopeForCapability`), so a flag here
 * and the hook it stands for always agree, wherever the plugin was loaded from. A named instance (a second router
 * stored as `<name>` with the router's type) counts through its stored type. The config overlay, which runs while the
 * config is read, uses `router-discovery-bundled.ts` instead.
 */

type RouterRecord = { id: string; type?: string };

function declares(provider: string | undefined, capability: ProviderRouterCapability): boolean {
  const trimmed = provider?.trim();
  if (!trimmed) {
    return false;
  }
  try {
    return (resolveRouterPluginScopeForCapability({ provider: trimmed, capability })?.pluginIds.length ?? 0) > 0;
  } catch {
    return false;
  }
}

function declaresForRecord(rec: RouterRecord, capability: ProviderRouterCapability): boolean {
  if (declares(rec.id, capability)) {
    return true;
  }
  const type = rec.type?.trim();
  return Boolean(type) && type?.toLowerCase() !== rec.id.trim().toLowerCase() && declares(type, capability);
}

/**
 * A router whose plugin maps its `/v1/models` rows (`providerRouter.<id>.enrichDiscoveredModels`): discovery and the
 * connection probe read that list at the router's root, whatever wire path its stored address carries.
 */
export function providerDeclaresRouterDiscovery(rec: RouterRecord): boolean {
  return declaresForRecord(rec, "enrichDiscoveredModels");
}

/**
 * A router that answers `/v1/models` per client key (`providerRouter.<id>.perKeyModels`): discovery reads it once per
 * account, and it is discovered whatever its stored discovery flag says, being centrally managed. Only a provider whose
 * manifest says so; a router an operator may take off discovery keeps that choice.
 */
export function providerListsModelsPerKey(rec: RouterRecord): boolean {
  return declaresForRecord(rec, "perKeyModels") && providerDeclaresRouterDiscovery(rec);
}

/**
 * A router whose accounts are read through its management API (its owner's `"router-management"` usage mode, as the
 * usage reader decides it): discovery runs its adapter sync after each good list.
 */
export function providerReadsRouterManagement(rec: RouterRecord): boolean {
  try {
    return resolveRouterManagementOwner({ provider: rec.id }) !== undefined;
  } catch {
    return false;
  }
}
