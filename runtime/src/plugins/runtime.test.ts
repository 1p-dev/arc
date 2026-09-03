import { afterEach, describe, expect, it } from "vitest";
import {
  getTrustedEngramPluginInstance,
  TRUSTED_ENGRAM_PLUGIN_ID,
} from "../engram/trusted-plugin.js";
import {
  getTrustedMemorySpaceProviderPluginInstance,
  TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
} from "../memory-spaces/trusted-provider.js";
import { getCoreRegistrarIdentity } from "./plugin-instance.js";
import { createEmptyPluginRegistry } from "./registry.js";
import {
  getGatewayPluginToolRegistry,
  pinActivePluginHttpRouteRegistry,
  pinGatewayPluginToolRegistry,
  releasePinnedGatewayPluginToolRegistry,
  releasePinnedPluginHttpRouteRegistry,
  resetPluginRuntimeStateForTest,
  resolveActivePluginHttpRouteRegistry,
  setActivePluginRegistry,
} from "./runtime.js";

describe("plugin runtime route registry", () => {
  afterEach(() => {
    releasePinnedPluginHttpRouteRegistry();
    releasePinnedGatewayPluginToolRegistry();
    resetPluginRuntimeStateForTest();
  });

  it("keeps the gateway tool registry when the active plugin registry changes", () => {
    const gatewayRegistry = createEmptyPluginRegistry();
    const hookRegistry = createEmptyPluginRegistry();

    setActivePluginRegistry(gatewayRegistry);
    pinGatewayPluginToolRegistry(gatewayRegistry);
    setActivePluginRegistry(hookRegistry);

    expect(getGatewayPluginToolRegistry()).toBe(gatewayRegistry);
  });

  it("keeps the core registrar trusted through activation, pin, release and reset (THE FLIP)", () => {
    // Deploy-76 fix (verify-75 D1): trust is the runtime's OWN registrar,
    // minted at process start -- NEVER resolved from a loaded plugin record.
    // The old pins bound trust to the registry's team-orchestration winner;
    // after the flip no such plugin exists, and resolving from the registry
    // is exactly what wiped the trusted slot at deploy 75.
    const core = getCoreRegistrarIdentity();
    expect(getTrustedEngramPluginInstance()).toBe(core);
    expect(getTrustedMemorySpaceProviderPluginInstance()).toBe(core);
    expect(TRUSTED_ENGRAM_PLUGIN_ID).toBe(core.pluginId);
    expect(TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID).toBe(core.pluginId);

    const registry = createEmptyPluginRegistry();
    const impostor = {
      id: "team-orchestration",
      source: "/configured/team-orchestration/index.ts",
      status: "loaded" as const,
    } as (typeof registry.plugins)[number];
    registry.plugins.push(impostor);

    setActivePluginRegistry(registry);
    pinGatewayPluginToolRegistry(registry);
    expect(getTrustedEngramPluginInstance()).toBe(core);
    expect(getTrustedMemorySpaceProviderPluginInstance()).toBe(core);

    releasePinnedGatewayPluginToolRegistry();
    setActivePluginRegistry(createEmptyPluginRegistry());
    expect(getTrustedEngramPluginInstance()).toBe(core);

    resetPluginRuntimeStateForTest();
    expect(getTrustedEngramPluginInstance()).toBe(core);
    expect(getTrustedMemorySpaceProviderPluginInstance()).toBe(core);
  });

  it("keeps the pinned route registry when the active plugin registry changes", () => {
    const startupRegistry = createEmptyPluginRegistry();
    const laterRegistry = createEmptyPluginRegistry();

    setActivePluginRegistry(startupRegistry);
    pinActivePluginHttpRouteRegistry(startupRegistry);
    setActivePluginRegistry(laterRegistry);

    expect(resolveActivePluginHttpRouteRegistry(laterRegistry)).toBe(startupRegistry);
  });

  it("falls back to the provided registry when the pinned route registry has no routes", () => {
    const startupRegistry = createEmptyPluginRegistry();
    const explicitRegistry = createEmptyPluginRegistry();
    explicitRegistry.httpRoutes.push({
      path: "/demo",
      auth: "plugin",
      match: "exact",
      handler: () => true,
      pluginId: "demo",
      source: "test",
    });

    setActivePluginRegistry(startupRegistry);
    pinActivePluginHttpRouteRegistry(startupRegistry);

    expect(resolveActivePluginHttpRouteRegistry(explicitRegistry)).toBe(explicitRegistry);
  });

  it("prefers the pinned route registry when it already owns routes", () => {
    const startupRegistry = createEmptyPluginRegistry();
    const explicitRegistry = createEmptyPluginRegistry();
    startupRegistry.httpRoutes.push({
      path: "/bluebubbles-webhook",
      auth: "plugin",
      match: "exact",
      handler: () => true,
      pluginId: "bluebubbles",
      source: "test",
    });
    explicitRegistry.httpRoutes.push({
      path: "/plugins/diffs",
      auth: "plugin",
      match: "prefix",
      handler: () => true,
      pluginId: "diffs",
      source: "test",
    });

    setActivePluginRegistry(startupRegistry);
    pinActivePluginHttpRouteRegistry(startupRegistry);

    expect(resolveActivePluginHttpRouteRegistry(explicitRegistry)).toBe(startupRegistry);
  });
});
