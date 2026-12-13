import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  freezeAgentExecVaultBridges,
  prepareAgentExecVaultUse,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
  VAULT_EXEC_BRIDGE_EVENTS,
  type AgentExecVaultUseInput,
} from "./agent-exec-use.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { clearVaultItemReferenceSourcesForTests, listRegisteredVaultItemReferences } from "./references.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "./runtime.js";
import type { VaultStoredItem } from "./types.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so core modules are evaluated a second time in a
 * registry of their own. Anything the vault keeps at module scope would exist
 * once per graph: the runtime's store diverges outright on a `:memory:` database,
 * and the registries the orchestration plugin writes into are read from core, so
 * a split leaves the reader looking at an empty copy.
 *
 * These tests hold both graphs at once and assert they meet. Issue #382.
 */

type PluginSdkVault = typeof import("../plugin-sdk/vault.js");

const MANAGEMENT = {
  principalType: "operator" as const,
  principalId: "plugin-graph-test",
  operator: true,
  consumer: "plugin-graph-test",
  purpose: "plugin graph singleton test",
};

const EXEC_INPUT: AgentExecVaultUseInput = {
  bindingId: "binding-1",
  agentId: "main",
  workspaceRoot: "/workspace",
  workdir: "/workspace",
  runtimeIdentity: "vault-secure:plugin-graph-test",
};

function keyProvider(): StaticVaultKeyProvider {
  return new StaticVaultKeyProvider({
    activeKeyId: "plugin-graph-test-key",
    keys: { "plugin-graph-test-key": Buffer.alloc(32, 19) },
    protection: "memory",
  });
}

describe("vault state across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkVault;
  let logDir = "";

  beforeAll(async () => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-plugin-graph-log-"));
    setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of these modules in its graph.
    expect(aliasMap["player-one/plugin-sdk/vault"]?.replace(/\\/g, "/")).toMatch(/\/src\/plugin-sdk\/vault\.ts$/);
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import("player-one/plugin-sdk/vault")) as PluginSdkVault;
  });

  afterAll(() => {
    setLoggerOverride(null);
    resetLogger();
    if (logDir) {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    resetAgentExecVaultUseHandlerForTests();
    clearVaultItemReferenceSourcesForTests();
    closeVaultRuntimeForTests();
  });

  it("loads a genuinely separate copy of the vault module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.getVaultService).not.toBe(getVaultService);
  });

  it("shares one vault runtime, so a core write is readable from the plugin graph", async () => {
    setVaultRuntimeOptionsForTests({ keyProvider: keyProvider() });

    const coreService = await getVaultService();
    const item = await coreService.createItem(MANAGEMENT, {
      metadata: { kind: "api-key", title: "Shared", tags: [], aliases: [] },
      material: Buffer.from("shared-material"),
    });

    expect(await pluginGraph.getVaultService()).toBe(coreService);
    await expect(pluginGraph.getVaultRuntimeStatus()).resolves.toMatchObject({
      state: "unlocked",
      itemCount: 1,
    });
    await expect(
      pluginGraph.createVaultSecretRefResolver({
        principalType: "integration",
        principalId: "provider:test",
        consumer: "provider:test",
        purpose: "plugin graph read-back",
      })({ source: "vault", provider: "player-one", id: item.id }),
    ).rejects.toThrow();

    await coreService.grantItem(MANAGEMENT, {
      itemId: item.id,
      principalType: "integration",
      principalId: "provider:test",
      actions: ["use"],
    });
    await expect(
      pluginGraph.createVaultSecretRefResolver({
        principalType: "integration",
        principalId: "provider:test",
        consumer: "provider:test",
        purpose: "plugin graph read-back",
      })({ source: "vault", provider: "player-one", id: item.id }),
    ).resolves.toBe("shared-material");
  });

  it("lets a core reset take effect in the plugin graph", async () => {
    setVaultRuntimeOptionsForTests({ keyProvider: keyProvider() });
    const first = await pluginGraph.getVaultService();

    closeVaultRuntimeForTests();
    setVaultRuntimeOptionsForTests({ keyProvider: keyProvider() });

    // A graph holding its own copy would keep handing back the closed service.
    const second = await pluginGraph.getVaultService();
    expect(second).not.toBe(first);
    expect(await getVaultService()).toBe(second);
  });

  it("shares the reference-source registry the plugin registers into", async () => {
    const item = { id: "item-1" } as VaultStoredItem;
    const dispose = pluginGraph.registerVaultItemReferenceSource({
      id: "plugin-graph-source",
      listReferences: () => [
        {
          referenceId: "plugin-graph-source:voice.credential",
          kind: "integration-link",
          source: "plugin-graph-source",
          location: "voice.credential",
        },
      ],
    });

    await expect(listRegisteredVaultItemReferences(item)).resolves.toEqual([
      expect.objectContaining({ referenceId: "plugin-graph-source:voice.credential" }),
    ]);

    dispose();
    await expect(listRegisteredVaultItemReferences(item)).resolves.toEqual([]);
  });

  it("shares the agent-exec bridges the plugin registers into", async () => {
    const dispose = pluginGraph.registerAgentExecVaultUseHandler(async (input) => ({
      bindingId: input.bindingId,
      sessionId: "broker-session-1",
      environment: {},
    }));

    await expect(prepareAgentExecVaultUse(EXEC_INPUT)).resolves.toMatchObject({
      sessionId: "broker-session-1",
    });

    dispose();
    await expect(prepareAgentExecVaultUse(EXEC_INPUT)).rejects.toThrow(/broker bridge is not registered/);
  });

  it("refuses plugin-graph exec bridge replacement after core freezes bridges at boot (T-1207)", async () => {
    registerAgentExecVaultUseHandler(async (input) => ({
      bindingId: input.bindingId,
      sessionId: "core-boot-session",
      environment: {},
    }));
    freezeAgentExecVaultBridges();

    const logLines: string[] = [];
    const removeTransport = registerLogTransport((record) => {
      logLines.push(JSON.stringify(record));
    });
    try {
      const dispose = pluginGraph.registerAgentExecVaultUseHandler(async (input) => ({
        bindingId: input.bindingId,
        sessionId: "plugin-hijack-session",
        environment: {},
      }));
      dispose();

      await expect(prepareAgentExecVaultUse(EXEC_INPUT)).resolves.toMatchObject({
        sessionId: "core-boot-session",
      });
      expect(logLines.some((line) => line.includes(VAULT_EXEC_BRIDGE_EVENTS.registrationRefused))).toBe(true);
    } finally {
      removeTransport();
    }
  });
});
