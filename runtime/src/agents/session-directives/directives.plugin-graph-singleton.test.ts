import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { flowEditorSessions, getFlowEditorState, isFlowEditorSession } from "./flow-editor.js";
import { forgeActiveSessions, isForgeSession } from "./forge.js";

/**
 * These two maps have a writer and a reader on OPPOSITE sides of the plugin
 * loader's second module graph: `agents/registry/management-rpc.ts` sets them
 * (runtime code the plugin registers through player-one-agent-management, so it
 * runs in the loader's graph), and the `before_prompt_build` hook reads them
 * a turn later from core's graph (plugin-migration chunk 22).
 *
 * Two maps would not fail loudly. The RPC would resolve, the prompt builder
 * would find nothing set, and the operator would get a generic assistant with
 * no forge or flow-editor section -- no error, no log line, and a bug that only
 * shows up as "the forge chat doesn't know it's a forge chat".
 */

type ForgeModule = typeof import("./forge.js");
type FlowEditorModule = typeof import("./flow-editor.js");
type PluginSdkDirectives = ForgeModule & FlowEditorModule;

describe("session directive flags across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkDirectives;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source. The player-one-agent-management seam this guard used to name retired
    // with THE FLIP (its writer is core-called by the flip recorder now), but
    // the premise survives it: bundled extensions still load through the
    // loader's second graph, so the alias map must still point plugin-sdk
    // subpaths at source -- pinned on the surviving seam.
    expect(aliasMap["player-one/plugin-sdk/player-one-filesystem-migrations"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/player-one-filesystem-migrations\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    const here = dirname(modulePath);
    const forge = (await jiti.import(join(here, "forge.ts"))) as ForgeModule;
    const flowEditor = (await jiti.import(join(here, "flow-editor.ts"))) as FlowEditorModule;
    pluginGraph = { ...forge, ...flowEditor };
  }, 120_000);

  afterEach(() => {
    forgeActiveSessions.clear();
    flowEditorSessions.clear();
  });

  it("is a second evaluation, not the same module object", () => {
    // If jiti handed back this graph's module the test would prove nothing.
    expect(pluginGraph.isForgeSession).not.toBe(isForgeSession);
    expect(pluginGraph.isFlowEditorSession).not.toBe(isFlowEditorSession);
  });

  it("a forge session activated on one graph is active on the other", () => {
    // The direction that happens in production: the RPC writes, the hook reads.
    pluginGraph.forgeActiveSessions.set("agent:main:forge", Date.now());
    expect(isForgeSession("agent:main:forge")).toBe(true);

    forgeActiveSessions.set("agent:main:other", Date.now());
    expect(pluginGraph.isForgeSession("agent:main:other")).toBe(true);
  });

  it("deactivating a forge session on one graph clears it on the other", () => {
    forgeActiveSessions.set("agent:main:forge", Date.now());
    pluginGraph.forgeActiveSessions.delete("agent:main:forge");
    expect(isForgeSession("agent:main:forge")).toBe(false);
  });

  it("a flow-editor target published on one graph is readable on the other", () => {
    // Both halves matter: the boolean AND the state. A split map would let
    // `isFlowEditorSession` still answer true via the session-index fallback
    // while `getFlowEditorState` returned undefined -- a flow editor with no
    // flow, which is worse than an honest miss.
    pluginGraph.flowEditorSessions.set("agent:main:flow", {
      workspaceId: "ws-1",
      flowPath: "flows/a/FLOW.md",
      flowName: "Alpha",
      ts: Date.now(),
    });
    expect(isFlowEditorSession("agent:main:flow")).toBe(true);
    expect(getFlowEditorState("agent:main:flow")).toMatchObject({ flowName: "Alpha" });
  });
});
