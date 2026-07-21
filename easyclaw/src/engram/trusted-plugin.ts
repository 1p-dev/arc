import type { PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const TRUSTED_ENGRAM_PLUGIN_ID = "team-orchestration";

type TrustedEngramPluginState = {
  active?: PluginInstanceIdentity;
};

const TRUSTED_ENGRAM_PLUGIN_STATE_KEY: unique symbol = Symbol.for(
  "openclaw.engram.trustedPluginInstance",
) as unknown as typeof TRUSTED_ENGRAM_PLUGIN_STATE_KEY;

const state = resolveGlobalSingleton<TrustedEngramPluginState>(
  TRUSTED_ENGRAM_PLUGIN_STATE_KEY,
  () => ({}),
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
