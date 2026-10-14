import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import { listCatalogue, listToolsForAgent, setCatalogue } from "./catalogue.js";
import type { DynamicToolDefinition } from "./schema.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles
 * it with its own jiti instance, so outside a dist runtime the catalogue module
 * is evaluated a second time in a registry of its own. The catalogue exists to
 * be ONE catalogue per process: the registrar fills it at boot from the
 * definitions on disk, and the provisioning sweep, the prompt advertisement and
 * the sandbox reprovision all read it.
 *
 * Two catalogues would not fail loudly. `setCatalogue` would resolve, the
 * readers on the other graph would simply see an empty list, and every jailed
 * agent would quietly lose its dynamic tools with no error anywhere. So the
 * guarantee is asserted here rather than assumed: this holds both graphs at
 * once and proves a write in one is visible in the other, in both directions.
 *
 * The same `Symbol.for` state applies to `secret-store.ts`, whose one-shot
 * legacy import promise would otherwise run once per graph, concurrently,
 * against the same vault.
 */

type PluginSdkDynamicTools = typeof import("../../../agents/tools/dynamic/catalogue.js");

function def(name: string, agentId: string): DynamicToolDefinition {
  return {
    name,
    description: `${name} proves the two graphs share one catalogue`,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://api.example.test/x" },
    response: { fields: [] },
    availableToAgents: [agentId],
    createdAt: "2026-08-29T00:00:00.000Z",
    createdBy: "main",
    version: 1,
    verification: {
      status: "verified",
      testedAt: "2026-08-29T00:00:00.000Z",
      mode: "live",
      by: "main",
    },
  } as DynamicToolDefinition;
}

describe("dynamic-tool catalogue across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkDynamicTools;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of the catalogue in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents", "tools", "dynamic", "catalogue.ts"),
    )) as PluginSdkDynamicTools;
  }, 120_000);

  afterEach(() => {
    setCatalogue([]);
  });

  it("is a second evaluation, not the same module object", () => {
    // If jiti handed back this graph's module the test would prove nothing, so
    // assert the split it is written to defeat.
    expect(pluginGraph.setCatalogue).not.toBe(setCatalogue);
  });

  it("a tool registered on the gateway graph is granted on the plugin graph", () => {
    setCatalogue([def("sandbox_from_gateway", "jailbot")]);
    expect(pluginGraph.listToolsForAgent("jailbot", null)).toEqual(["sandbox_from_gateway"]);
  });

  it("a tool registered on the plugin graph is granted on the gateway graph", () => {
    pluginGraph.setCatalogue([def("sandbox_from_plugin", "jailbot")]);
    expect(listToolsForAgent("jailbot", null)).toEqual(["sandbox_from_plugin"]);
    expect(listCatalogue().map((d) => d.name)).toEqual(["sandbox_from_plugin"]);
  });

  it("a retirement on one graph withdraws the tool on the other", () => {
    setCatalogue([def("sandbox_shared", "jailbot")]);
    expect(pluginGraph.listToolsForAgent("jailbot", null)).toEqual(["sandbox_shared"]);
    pluginGraph.setCatalogue([]);
    expect(listToolsForAgent("jailbot", null)).toEqual([]);
    expect(listCatalogue()).toEqual([]);
  });
});
