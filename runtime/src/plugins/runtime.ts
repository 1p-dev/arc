import { setTrustedEngramPluginInstance } from "../engram/trusted-plugin.js";
import { setPluginGatewayMethodScopes } from "../gateway/method-scopes.js";
import { setTrustedMemorySpaceProviderPluginInstance } from "../memory-spaces/trusted-provider.js";
import { getCoreRegistrarIdentity } from "./plugin-instance.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRegistry } from "./registry.js";

const REGISTRY_STATE = Symbol.for("player-one.pluginRegistryState");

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

export function setActivePluginRegistry(registry: PluginRegistry, cacheKey?: string) {
  // The trusted engram / memory-spaces identities are NOT resolved from the
  // registry any more (THE FLIP, deploy-76 fix): the runtime's own registrar
  // is the trusted identity, minted at process start
  // (plugin-instance.ts getCoreRegistrarIdentity; the gates default to it).
  // Resolving from a loaded plugin id here is exactly what broke deploy 75 --
  // no plugin carries the surface, so activation wiped the trusted slot.
  state.registry = registry;
  setPluginGatewayMethodScopes(registry.gatewayMethodScopes);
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
  // Trusted identities no longer track the pinned registry (THE FLIP,
  // deploy-76 fix) -- see the note in setActivePluginRegistry.
  state.gatewayToolRegistry = registry;
}

export function releasePinnedGatewayPluginToolRegistry(registry?: PluginRegistry): void {
  if (registry && state.gatewayToolRegistry !== registry) {
    return;
  }
  state.gatewayToolRegistry = null;
}

export function getGatewayPluginToolRegistry(): PluginRegistry | null {
  return state.gatewayToolRegistry;
}

export function requireActivePluginRegistry(): PluginRegistry {
  if (!state.registry) {
    state.registry = createEmptyPluginRegistry();
    setPluginGatewayMethodScopes(state.registry.gatewayMethodScopes);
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
  setPluginGatewayMethodScopes(undefined);
  state.httpRouteRegistry = emptyRegistry;
  state.httpRouteRegistryPinned = false;
  state.gatewayToolRegistry = null;
  state.key = null;
  state.version += 1;
  // Reset restores the process-start default: the core registrar is trusted
  // intrinsically (THE FLIP) -- undefined would refuse the runtime itself.
  setTrustedEngramPluginInstance(getCoreRegistrarIdentity());
  setTrustedMemorySpaceProviderPluginInstance(getCoreRegistrarIdentity());
}
