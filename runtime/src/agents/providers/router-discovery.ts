import { curatedProviderFileId } from "../../catalog/curated-models.js";
import { BUNDLED_PLUGIN_METADATA } from "../../plugins/bundled-plugin-metadata.js";
import {
  type ProviderRouterCapability,
  resolveRouterManagementOwner,
  resolveRouterPluginScopeForCapability,
} from "../../plugins/providers.js";
import { hasProviderAccountModelLists } from "./router-account-lists.js";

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

/**
 * The stored type a record may stand for, as the scope rule allows it: only for an id no catalogue file and no bundled
 * manifest claims (a named instance), so a claimed provider stored with a forged router type never takes that
 * router's hooks.
 */
function namedInstanceType(rec: RouterRecord): string | undefined {
  const id = rec.id.trim().toLowerCase();
  const type = rec.type?.trim().toLowerCase();
  if (!type || type === id || curatedProviderFileId(id) !== undefined) {
    return undefined;
  }
  const claimed = BUNDLED_PLUGIN_METADATA.some((entry) =>
    (entry.manifest.providers ?? []).some((providerId) => providerId.trim().toLowerCase() === id),
  );
  return claimed ? undefined : type;
}

function declaresForRecord(rec: RouterRecord, capability: ProviderRouterCapability): boolean {
  if (declares(rec.id, capability)) {
    return true;
  }
  const type = namedInstanceType(rec);
  return type !== undefined && declares(type, capability);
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
 * Whether a per-key router currently has a live model list (in memory or persisted across restarts) replacing any
 * fallback curated catalogue rows. False before the first fetch so fallback catalogue rows show until an account lists.
 */
export function providerHasActivePerKeyModelList(providerId: string, profileIds?: ReadonlySet<string>): boolean {
  const id = providerId.trim().toLowerCase();
  if (!id) {
    return false;
  }
  return providerListsModelsPerKey({ id }) && hasProviderAccountModelLists(id, profileIds);
}

/**
 * A router whose accounts are read through its management API (its owner's `"router-management"` usage mode, as the
 * usage reader decides it): discovery runs its adapter sync after each good list.
 */
export function providerReadsRouterManagement(rec: RouterRecord): boolean {
  const type = namedInstanceType(rec);
  try {
    return (
      resolveRouterManagementOwner({ provider: rec.id }) !== undefined ||
      (type !== undefined && resolveRouterManagementOwner({ provider: type }) !== undefined)
    );
  } catch {
    return false;
  }
}
