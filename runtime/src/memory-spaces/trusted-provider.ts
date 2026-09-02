import {
  getCoreRegistrarIdentity,
  type PluginInstanceIdentity,
} from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * THE FLIP (chunk 23, deploy-76 fix): the trusted identity is the gateway's
 * OWN registrar, not a loaded plugin -- same re-key as the engram gate.
 */
export const TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID = "easy-core";

type TrustedMemorySpaceProviderState = {
  active?: PluginInstanceIdentity;
};

const TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY: unique symbol = Symbol.for(
  "openclaw.memorySpaces.trustedProviderPluginInstance",
) as unknown as typeof TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY;

const state = resolveGlobalSingleton<TrustedMemorySpaceProviderState>(
  TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY,
  // Trusted from process start; see trusted-plugin.ts (the engram twin).
  () => ({ active: getCoreRegistrarIdentity() }),
);

export function setTrustedMemorySpaceProviderPluginInstance(
  identity: PluginInstanceIdentity | undefined,
): void {
  if (identity && identity.pluginId !== TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID) {
    throw new Error("memory_space_provider_plugin_not_authorized");
  }
  state.active = identity;
}

export function isTrustedMemorySpaceProviderPluginInstance(
  identity: PluginInstanceIdentity | undefined,
): identity is PluginInstanceIdentity {
  return identity !== undefined && identity === state.active;
}

export function getTrustedMemorySpaceProviderPluginInstance():
  | PluginInstanceIdentity
  | undefined {
  return state.active;
}

export function assertTrustedMemorySpaceProviderPluginInstance(
  identity: PluginInstanceIdentity | undefined,
): asserts identity is PluginInstanceIdentity {
  if (!isTrustedMemorySpaceProviderPluginInstance(identity)) {
    throw new Error("memory_space_provider_plugin_not_authorized");
  }
}
