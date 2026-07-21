import type { EngramCoreBridge } from "../plugin-sdk/engram.js";
import type { PluginRuntimeEngram } from "../plugins/runtime/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { TRUSTED_ENGRAM_PLUGIN_ID } from "./trusted-plugin.js";
import type { EngramRuntimeAdapter } from "./types.js";

export type EngramAdapterUnavailableCode =
  | "ENGRAM_RUNTIME_ADAPTER_UNAVAILABLE"
  | "ENGRAM_CORE_BRIDGE_UNAVAILABLE";

export class EngramAdapterUnavailableError extends Error {
  constructor(public readonly code: EngramAdapterUnavailableCode) {
    super(code.toLowerCase());
    this.name = "EngramAdapterUnavailableError";
  }
}

type Registration<T> = {
  value: T;
};

type EngramAdapterRegistry = {
  runtime?: Registration<EngramRuntimeAdapter>;
  core?: Registration<EngramCoreBridge>;
};

const ENGRAM_ADAPTER_REGISTRY_KEY: unique symbol = Symbol.for(
  "openclaw.engram.adapterRegistry",
) as unknown as typeof ENGRAM_ADAPTER_REGISTRY_KEY;

const registry = resolveGlobalSingleton<EngramAdapterRegistry>(
  ENGRAM_ADAPTER_REGISTRY_KEY,
  () => ({}),
);

function assertTrustedPlugin(pluginId: string | undefined): void {
  if (pluginId !== TRUSTED_ENGRAM_PLUGIN_ID) {
    throw new Error("engram_runtime_plugin_not_authorized");
  }
}

function registerEngramRuntimeAdapter(
  pluginId: string | undefined,
  adapter: EngramRuntimeAdapter,
): () => void {
  assertTrustedPlugin(pluginId);
  if (registry.runtime) throw new Error("engram_runtime_adapter_already_registered");
  const registration: Registration<EngramRuntimeAdapter> = { value: adapter };
  registry.runtime = registration;
  return () => {
    if (registry.runtime === registration) delete registry.runtime;
  };
}

export function hasEngramRuntimeAdapter(): boolean {
  return registry.runtime !== undefined;
}

export function getEngramRuntimeAdapter(): EngramRuntimeAdapter {
  const adapter = registry.runtime?.value;
  if (!adapter) {
    throw new EngramAdapterUnavailableError("ENGRAM_RUNTIME_ADAPTER_UNAVAILABLE");
  }
  return adapter;
}

export function registerEngramCoreBridge(bridge: EngramCoreBridge): () => void {
  if (registry.core) throw new Error("engram_core_bridge_already_registered");
  const registration: Registration<EngramCoreBridge> = { value: bridge };
  registry.core = registration;
  return () => {
    if (registry.core === registration) delete registry.core;
  };
}

export function getEngramCoreBridge(): EngramCoreBridge {
  const bridge = registry.core?.value;
  if (!bridge) {
    throw new EngramAdapterUnavailableError("ENGRAM_CORE_BRIDGE_UNAVAILABLE");
  }
  return bridge;
}

export function createPluginScopedEngramRuntime(pluginId: string | undefined): PluginRuntimeEngram {
  const trusted = <T>(operation: () => T): T => {
    assertTrustedPlugin(pluginId);
    return operation();
  };

  return {
    registerRuntimeAdapter: (adapter) =>
      trusted(() => registerEngramRuntimeAdapter(pluginId, adapter)),
    completeSleep: (input) => trusted(() => getEngramCoreBridge().completeSleep(input)),
    checkpointSleep: (input) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().checkpointEngramSleep(input))),
    triggerSleep: (input) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().triggerEngramSleep(input))),
    updateMemorySettings: (slug, patch) =>
      trusted(() => Promise.resolve(getEngramCoreBridge().updateEngramMemorySettings(slug, patch))),
  };
}
