import type { PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID = "team-orchestration";

type TrustedMemorySpaceProviderState = {
  active?: PluginInstanceIdentity;
};

const TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY: unique symbol = Symbol.for(
  "openclaw.memorySpaces.trustedProviderPluginInstance",
) as unknown as typeof TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY;

const state = resolveGlobalSingleton<TrustedMemorySpaceProviderState>(
  TRUSTED_MEMORY_SPACE_PROVIDER_STATE_KEY,
  () => ({}),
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
