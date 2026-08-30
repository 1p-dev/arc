import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../plugins/sdk-alias.js";
import {
  clearVaultMigrationEntryPointsForTests,
  registerVaultMigrationEntryPoints,
  scanProviderEnvironmentMigration,
  vaultMigrationEntryPointsRegistered,
} from "./registry.js";

/**
 * The plugin loader compiles `easy/plugin-sdk/*` with a jiti instance of its
 * own, so this module is evaluated a second time in a registry the core graph
 * cannot see. The gateway's boot registers the entry points in ONE of those
 * graphs and `oc_vault_manage` reads them from the other. Held at module scope
 * the slot would be per-graph: boot would register into a copy nothing reads,
 * and every migration action would refuse with the wiring-fault message while
 * the wiring was in fact correct.
 */
type Registry = typeof import("./registry.js");

const RUNTIME = { service: {}, context: {}, config: {}, env: {} } as never;

describe("the migration entry-point registry across plugin loader module graphs", () => {
  let pluginGraph: Registry;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(buildPluginLoaderAliasMap(modulePath)),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      fileURLToPath(new URL("./registry.ts", import.meta.url)),
    )) as Registry;
  });

  afterEach(() => {
    clearVaultMigrationEntryPointsForTests();
    pluginGraph.clearVaultMigrationEntryPointsForTests();
  });

  it("loads a genuinely separate copy of the module", () => {
    // Without this the convergence checks below would be trivially true.
    expect(pluginGraph.registerVaultMigrationEntryPoints).not.toBe(
      registerVaultMigrationEntryPoints,
    );
  });

  it("registers in one graph and reads in the other", async () => {
    const scanProviderEnvironment = vi.fn(async () => ({ candidates: [], summary: {} }) as never);
    registerVaultMigrationEntryPoints({
      scanProviderEnvironment,
      importProviderEnvironment: vi.fn() as never,
      scanOpenClawConfig: vi.fn() as never,
      importOpenClawConfig: vi.fn() as never,
    });

    expect(pluginGraph.vaultMigrationEntryPointsRegistered()).toBe(true);
    await pluginGraph.scanProviderEnvironmentMigration(RUNTIME);
    expect(scanProviderEnvironment).toHaveBeenCalledTimes(1);
  });

  it("and in the other direction", async () => {
    const scanProviderEnvironment = vi.fn(async () => ({ candidates: [], summary: {} }) as never);
    pluginGraph.registerVaultMigrationEntryPoints({
      scanProviderEnvironment,
      importProviderEnvironment: vi.fn() as never,
      scanOpenClawConfig: vi.fn() as never,
      importOpenClawConfig: vi.fn() as never,
    });

    expect(vaultMigrationEntryPointsRegistered()).toBe(true);
    await scanProviderEnvironmentMigration(RUNTIME);
    expect(scanProviderEnvironment).toHaveBeenCalledTimes(1);
  });

  it("a clear in one graph clears the other", () => {
    registerVaultMigrationEntryPoints({
      scanProviderEnvironment: vi.fn() as never,
      importProviderEnvironment: vi.fn() as never,
      scanOpenClawConfig: vi.fn() as never,
      importOpenClawConfig: vi.fn() as never,
    });
    pluginGraph.clearVaultMigrationEntryPointsForTests();
    expect(vaultMigrationEntryPointsRegistered()).toBe(false);
  });
});
