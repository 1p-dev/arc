import { getCoreRegistrarIdentity, type PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * THE FLIP (chunk 23, deploy-76 fix): the trusted identity is the runtime's
 * OWN registrar, not a loaded plugin. The engram surface registers from
 * `gateway/player-one-registrations/install.ts` with the core identity; a loaded
 * plugin id can no longer be the key because no plugin carries this surface.
 */
export const TRUSTED_ENGRAM_PLUGIN_ID = "player-one-core";

type TrustedEngramPluginState = {
  active?: PluginInstanceIdentity;
};

const TRUSTED_ENGRAM_PLUGIN_STATE_KEY: unique symbol = Symbol.for(
  "player-one.engram.trustedPluginInstance",
) as unknown as typeof TRUSTED_ENGRAM_PLUGIN_STATE_KEY;

const state = resolveGlobalSingleton<TrustedEngramPluginState>(
  TRUSTED_ENGRAM_PLUGIN_STATE_KEY,
  // Trusted from process start: the core registrar's identity is intrinsic,
  // minted by the runtime -- not resolved from any registry at activation.
  () => ({ active: getCoreRegistrarIdentity() }),
);

export function setTrustedEngramPluginInstance(identity: PluginInstanceIdentity | undefined): void {
  if (identity && identity.pluginId !== TRUSTED_ENGRAM_PLUGIN_ID) {
    throw new Error("engram_runtime_plugin_not_authorized");
  }
  state.active = identity;
}

export function getTrustedEngramPluginInstance(): PluginInstanceIdentity | undefined {
  return state.active;
}

export function isTrustedEngramPluginInstance(
  identity: PluginInstanceIdentity | undefined,
): identity is PluginInstanceIdentity {
  return identity !== undefined && identity === state.active;
}

export function assertTrustedEngramPluginInstance(
  identity: PluginInstanceIdentity | undefined,
): asserts identity is PluginInstanceIdentity {
  if (!isTrustedEngramPluginInstance(identity)) {
    throw new Error("engram_runtime_plugin_not_authorized");
  }
}
