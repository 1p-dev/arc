import {
  TRUSTED_ENGRAM_PLUGIN_ID,
  setTrustedEngramPluginInstance,
} from "../engram/trusted-plugin.js";
import {
  TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
  setTrustedMemorySpaceProviderPluginInstance,
} from "../memory-spaces/trusted-provider.js";
import { getPluginInstanceIdentity } from "./plugin-instance.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRegistry } from "./registry.js";

const REGISTRY_STATE = Symbol.for("openclaw.pluginRegistryState");

type RegistryState = {
  registry: PluginRegistry | null;
  httpRouteRegistry: PluginRegistry | null;
  httpRouteRegistryPinned: boolean;
  gatewayToolRegistry: PluginRegistry | null;
  key: string | null;
  version: number;
};

const state: RegistryState = (() => {
  const globalState = globalThis as typeof globalThis & {
    [REGISTRY_STATE]?: RegistryState;
  };
  if (!globalState[REGISTRY_STATE]) {
    globalState[REGISTRY_STATE] = {
      registry: createEmptyPluginRegistry(),
      httpRouteRegistry: null,
      httpRouteRegistryPinned: false,
      gatewayToolRegistry: null,
      key: null,
      version: 0,
    };
  }
  return globalState[REGISTRY_STATE];
})();

function resolveTrustedEngramPluginInstance(registry: PluginRegistry | null) {
  const trustedRecord = registry?.plugins?.find(
    (plugin) => plugin.id === TRUSTED_ENGRAM_PLUGIN_ID && plugin.status === "loaded",
  );
  return trustedRecord ? getPluginInstanceIdentity(trustedRecord) : undefined;
}

function resolveTrustedMemorySpaceProviderPluginInstance(registry: PluginRegistry | null) {
  const trustedRecord = registry?.plugins?.find(
    (plugin) =>
      plugin.id === TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID && plugin.status === "loaded",
  );
  return trustedRecord ? getPluginInstanceIdentity(trustedRecord) : undefined;
}

export function setActivePluginRegistry(registry: PluginRegistry, cacheKey?: string) {
  if (!state.gatewayToolRegistry) {
    setTrustedEngramPluginInstance(resolveTrustedEngramPluginInstance(registry));
    setTrustedMemorySpaceProviderPluginInstance(
      resolveTrustedMemorySpaceProviderPluginInstance(registry),
    );
  }
  state.registry = registry;
  if (!state.httpRouteRegistryPinned) {
    state.httpRouteRegistry = registry;
  }
  state.key = cacheKey ?? null;
  state.version += 1;
}

export function getActivePluginRegistry(): PluginRegistry | null {
  return state.registry;
}

export function pinGatewayPluginToolRegistry(registry: PluginRegistry): void {
  state.gatewayToolRegistry = registry;
  setTrustedEngramPluginInstance(resolveTrustedEngramPluginInstance(registry));
  setTrustedMemorySpaceProviderPluginInstance(
    resolveTrustedMemorySpaceProviderPluginInstance(registry),
  );
}

export function releasePinnedGatewayPluginToolRegistry(registry?: PluginRegistry): void {
  if (registry && state.gatewayToolRegistry !== registry) {
    return;
  }
  state.gatewayToolRegistry = null;
  setTrustedEngramPluginInstance(resolveTrustedEngramPluginInstance(state.registry));
  setTrustedMemorySpaceProviderPluginInstance(
    resolveTrustedMemorySpaceProviderPluginInstance(state.registry),
  );
}

export function getGatewayPluginToolRegistry(): PluginRegistry | null {
  return state.gatewayToolRegistry;
}

export function requireActivePluginRegistry(): PluginRegistry {
  if (!state.registry) {
    state.registry = createEmptyPluginRegistry();
    if (!state.httpRouteRegistryPinned) {
      state.httpRouteRegistry = state.registry;
    }
    state.version += 1;
  }
  return state.registry;
}

export function pinActivePluginHttpRouteRegistry(registry: PluginRegistry) {
  state.httpRouteRegistry = registry;
  state.httpRouteRegistryPinned = true;
}

export function releasePinnedPluginHttpRouteRegistry(registry?: PluginRegistry) {
  if (registry && state.httpRouteRegistry !== registry) {
    return;
  }
  state.httpRouteRegistryPinned = false;
  state.httpRouteRegistry = state.registry;
}

export function getActivePluginHttpRouteRegistry(): PluginRegistry | null {
  return state.httpRouteRegistry ?? state.registry;
}

export function requireActivePluginHttpRouteRegistry(): PluginRegistry {
  const existing = getActivePluginHttpRouteRegistry();
  if (existing) {
    return existing;
  }
  const created = requireActivePluginRegistry();
  state.httpRouteRegistry = created;
  return created;
}

export function resolveActivePluginHttpRouteRegistry(fallback: PluginRegistry): PluginRegistry {
  const routeRegistry = getActivePluginHttpRouteRegistry();
  if (!routeRegistry) {
    return fallback;
  }
  const routeCount = routeRegistry.httpRoutes?.length ?? 0;
  const fallbackRouteCount = fallback.httpRoutes?.length ?? 0;
  if (routeCount === 0 && fallbackRouteCount > 0) {
    return fallback;
  }
  return routeRegistry;
}

export function getActivePluginRegistryKey(): string | null {
  return state.key;
}

export function getActivePluginRegistryVersion(): number {
  return state.version;
}

export function resetPluginRuntimeStateForTest(): void {
  const emptyRegistry = createEmptyPluginRegistry();
  state.registry = emptyRegistry;
  state.httpRouteRegistry = emptyRegistry;
  state.httpRouteRegistryPinned = false;
  state.gatewayToolRegistry = null;
  state.key = null;
  state.version += 1;
  setTrustedEngramPluginInstance(undefined);
  setTrustedMemorySpaceProviderPluginInstance(undefined);
}
