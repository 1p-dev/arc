import { resolveGlobalSingleton } from "../shared/global-singleton.js";

declare const pluginInstanceIdentityBrand: unique symbol;

/** Opaque capability issued by the runtime for one resolved plugin record. */
export type PluginInstanceIdentity = Readonly<{
  pluginId: string;
  source: string;
  [pluginInstanceIdentityBrand]: true;
}>;

type PluginRecordIdentitySource = object & {
  id: string;
  source: string;
};

const PLUGIN_INSTANCE_IDENTITIES_KEY: unique symbol = Symbol.for(
  "player-one.pluginInstanceIdentities",
) as unknown as typeof PLUGIN_INSTANCE_IDENTITIES_KEY;

const identities = resolveGlobalSingleton<WeakMap<object, PluginInstanceIdentity>>(
  PLUGIN_INSTANCE_IDENTITIES_KEY,
  () => new WeakMap(),
);

const CORE_REGISTRAR_IDENTITY_KEY: unique symbol = Symbol.for(
  "player-one.coreRegistrarIdentity",
) as unknown as typeof CORE_REGISTRAR_IDENTITY_KEY;

/**
 * The runtime's OWN identity (THE FLIP, plugin-migration chunk 23): the core
 * registrar that took over the retired plugin's surface. Minted by the
 * runtime, never from a plugin record, slot-held so both module graphs see
 * ONE object -- the trusted-plugin gates compare by reference.
 */
export function getCoreRegistrarIdentity(): PluginInstanceIdentity {
  return resolveGlobalSingleton<PluginInstanceIdentity>(
    CORE_REGISTRAR_IDENTITY_KEY,
    () =>
      Object.freeze({
        pluginId: "player-one-core",
        source: "core",
      }) as PluginInstanceIdentity,
  );
}

/** Return the stable, process-local capability for this exact resolved record. */
export function getPluginInstanceIdentity(record: PluginRecordIdentitySource): PluginInstanceIdentity {
  const existing = identities.get(record);
  if (existing) {
    return existing;
  }

  const identity = Object.freeze({
    pluginId: record.id,
    source: record.source,
  }) as PluginInstanceIdentity;
  identities.set(record, identity);
  return identity;
}
