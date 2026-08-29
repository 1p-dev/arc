import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../plugins/sdk-alias.js";
import { forgeActiveSessions, isForgeSession } from "./forge.js";
import { flowEditorSessions, getFlowEditorState, isFlowEditorSession } from "./flow-editor.js";

/**
 * These two maps have a writer and a reader on OPPOSITE sides of the plugin
 * loader's second module graph: `rpc/agent-management.ts` sets them, and the
 * `before_prompt_build` hook reads them a turn later. Both are plugin files
 * reaching this module through the seam, so the loader evaluates it a second
 * time in its own registry.
 *
 * Two maps would not fail loudly. The RPC would resolve, the prompt builder
 * would find nothing set, and the operator would get a generic assistant with
 * no forge or flow-editor section -- no error, no log line, and a bug that only
 * shows up as "the forge chat doesn't know it's a forge chat".
 */

type PluginSdkDirectives = typeof import("../../plugin-sdk/easy-session-directives.js");

describe("session directive flags across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkDirectives;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of these modules in its graph.
    expect(aliasMap["easy/plugin-sdk/easy-session-directives"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/easy-session-directives\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      "easy/plugin-sdk/easy-session-directives",
    )) as PluginSdkDirectives;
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
