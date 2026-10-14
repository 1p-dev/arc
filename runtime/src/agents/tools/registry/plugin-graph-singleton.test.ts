import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import {
  deleteAgentToolConfig,
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
  TOOL_CONFIG_VERSION,
} from "./agent-tool-config.js";
import { getTool, listTools, recordPluginTool } from "./catalog.js";

/**
 * Two stateful modules in this chunk, one copy of each per process.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles
 * it with a jiti instance of its own, so every module behind the seam is
 * evaluated a second time in a registry the core graph cannot see. For the
 * catalog that would mean the tools the plugin's boot wrapper records land
 * in one Map while a runtime reader lists the other; for the tool-config
 * store it would mean a `setAgentToolConfig` through the seam leaves the
 * core copy serving whatever it loaded at boot. Neither fails loudly.
 *
 * Each case primes one graph, writes through the other and requires the first
 * to see the change with no reload, so a regression to a module-scoped Map or
 * `let` turns these red rather than silent.
 */

type PluginSdkToolRegistry = typeof import("../../../agents/tools/registry/agent-tool-config.js") &
  typeof import("../../../agents/tools/registry/catalog.js");

let pluginGraph: PluginSdkToolRegistry;
let directory = "";
let previousStateDir: string | undefined;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of these modules in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = Object.assign(
    {},
    await jiti.import(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "..",
        "agents",
        "tools",
        "registry",
        "agent-tool-config.ts",
      ),
    ),
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents", "tools", "registry", "catalog.ts"),
    ),
  ) as PluginSdkToolRegistry;
});

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tool-registry-plugin-graph-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  fs.writeFileSync(
    path.join(directory, "plugin-state.json"),
    // The fixture must claim the CURRENT version: anything below it is a stale
    // store, and loadToolConfigCache wipes the map it was primed with, so the
    // graph-sharing assertion below fails for a reason that has nothing to do
    // with graph sharing. A literal here turned red on every version bump.
    `${JSON.stringify({ toolConfigVersion: TOOL_CONFIG_VERSION, toolConfig: { primed: { group: "worker", alsoAllow: [], deny: [] } } })}\n`,
  );
  loadToolConfigCache();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the tool catalog is one Map across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.recordPluginTool).not.toBe(recordPluginTool);
  });

  it("seeds the built-in mirror once and hands both graphs the same entries", () => {
    expect(pluginGraph.getTool("timer")).toBe(getTool("timer"));
    expect(pluginGraph.listTools().filter((t) => t.source === "player-one")).toHaveLength(
      listTools().filter((t) => t.source === "player-one").length,
    );
  });

  it("lists in core what the plugin graph recorded", () => {
    pluginGraph.recordPluginTool({ name: "zz_graph_plugin", description: "recorded via the seam" });
    expect(getTool("zz_graph_plugin")?.description).toBe("recorded via the seam");
    expect(listTools().map((t) => t.name)).toContain("zz_graph_plugin");
  });

  it("lists in the plugin graph what core recorded", () => {
    recordPluginTool({ name: "zz_graph_core", description: "recorded in core" });
    expect(pluginGraph.getTool("zz_graph_core")?.description).toBe("recorded in core");
    expect(pluginGraph.listTools().map((t) => t.name)).toContain("zz_graph_core");
  });
});

describe("the tool-config cache is one cache across the plugin loader's second graph", () => {
  it("shows core a write made through the plugin graph, with no reload", async () => {
    expect(getAgentToolConfig("primed")?.group).toBe("worker");
    await pluginGraph.setAgentToolConfig("via-seam", { group: "coordinator", alsoAllow: ["x"] });
    expect(getAgentToolConfig("via-seam")).toMatchObject({
      group: "coordinator",
      alsoAllow: ["x"],
    });
  });

  it("shows the plugin graph a delete made in core, with no reload", async () => {
    expect(pluginGraph.getAgentToolConfig("primed")?.group).toBe("worker");
    await deleteAgentToolConfig("primed");
    expect(pluginGraph.getAgentToolConfig("primed")).toBeNull();
    expect(getAgentToolConfig("primed")).toBeNull();
  });

  it("shows core a write made in core through the plugin graph's reader", async () => {
    await setAgentToolConfig("in-core", { group: "support", deny: ["exec"] });
    expect(pluginGraph.getAgentToolConfig("in-core")).toMatchObject({
      group: "support",
      deny: ["exec"],
    });
  });
});
