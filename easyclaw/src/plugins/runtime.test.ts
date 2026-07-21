import { afterEach, describe, expect, it } from "vitest";
import {
  getTrustedEngramPluginInstance,
  TRUSTED_ENGRAM_PLUGIN_ID,
} from "../engram/trusted-plugin.js";
import {
  getTrustedMemorySpaceProviderPluginInstance,
  TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
} from "../memory-spaces/trusted-provider.js";
import { getPluginInstanceIdentity } from "./plugin-instance.js";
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

  it("binds Engram trust to the exact loaded winner and clears it with the registry", () => {
    const registry = createEmptyPluginRegistry();
    const overridden = {
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/bundled/team-orchestration/index.ts",
      status: "disabled" as const,
    } as (typeof registry.plugins)[number];
    const winner = {
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/configured/team-orchestration/index.ts",
      status: "loaded" as const,
    } as (typeof registry.plugins)[number];
    registry.plugins.push(overridden, winner);

    setActivePluginRegistry(registry);

    expect(getTrustedEngramPluginInstance()).toBe(getPluginInstanceIdentity(winner));
    expect(getTrustedEngramPluginInstance()).not.toBe(getPluginInstanceIdentity(overridden));

    setActivePluginRegistry(createEmptyPluginRegistry());
    expect(getTrustedEngramPluginInstance()).toBeUndefined();
  });

  it("keeps Engram bound to the pinned gateway instance across later registry activations", () => {
    const gatewayRegistry = createEmptyPluginRegistry();
    const schemaRegistry = createEmptyPluginRegistry();
    const gatewayRecord = {
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/configured/team-orchestration/index.ts",
      status: "loaded" as const,
    } as (typeof gatewayRegistry.plugins)[number];
    const separatelyLoadedRecord = {
      ...gatewayRecord,
    } as (typeof schemaRegistry.plugins)[number];
    gatewayRegistry.plugins.push(gatewayRecord);
    schemaRegistry.plugins.push(separatelyLoadedRecord);

    setActivePluginRegistry(gatewayRegistry);
    pinGatewayPluginToolRegistry(gatewayRegistry);
    setActivePluginRegistry(schemaRegistry);

    expect(getTrustedEngramPluginInstance()).toBe(getPluginInstanceIdentity(gatewayRecord));
    expect(getTrustedEngramPluginInstance()).not.toBe(
      getPluginInstanceIdentity(separatelyLoadedRecord),
    );
  });

  it("pins and resets the exact Memory Space provider plugin instance", () => {
    const registry = createEmptyPluginRegistry();
    const providerRecord = {
      id: TRUSTED_MEMORY_SPACE_PROVIDER_PLUGIN_ID,
      source: "/configured/team-orchestration/index.ts",
      status: "loaded" as const,
    } as (typeof registry.plugins)[number];
    registry.plugins.push(providerRecord);

    setActivePluginRegistry(registry);
    expect(getTrustedMemorySpaceProviderPluginInstance()).toBe(
      getPluginInstanceIdentity(providerRecord),
    );

    resetPluginRuntimeStateForTest();
    expect(getTrustedMemorySpaceProviderPluginInstance()).toBeUndefined();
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
