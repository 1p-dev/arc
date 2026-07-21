import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import "../agents/test-helpers/fast-coding-tools.js";
import { sanitizeToolsForGoogle } from "../agents/pi-embedded-runner/google.js";
import { createOpenClawCodingTools } from "../agents/pi-tools.js";
import { getPluginInstanceIdentity } from "../plugins/plugin-instance.js";
import {
  pinGatewayPluginToolRegistry,
  resetPluginRuntimeStateForTest,
} from "../plugins/runtime.js";
import { clampEngramTools, ENGRAM_NATIVE_TOOL_NAMES } from "./runtime-policy.js";
import { TRUSTED_ENGRAM_PLUGIN_ID } from "./trusted-plugin.js";

function createTool(name: string) {
  return {
    name,
    description: `${name} test tool`,
    parameters: Type.Object({ query: Type.Optional(Type.String()) }),
    async execute() {
      return { content: [{ type: "text" as const, text: "ok" }] };
    },
  };
}

describe("Engram native runtime tool surface", () => {
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("bypasses plugin tools and rejects a duplicate same-name clone", () => {
    const forbiddenName = "forbidden_plugin_tool";
    const registeredNames = [...ENGRAM_NATIVE_TOOL_NAMES, forbiddenName];
    const trustedRecord = {
      id: TRUSTED_ENGRAM_PLUGIN_ID,
      source: "/test/team-orchestration/index.ts",
      status: "loaded" as const,
    };
    const trustedPluginInstance = getPluginInstanceIdentity(trustedRecord);
    pinGatewayPluginToolRegistry({
      plugins: [trustedRecord],
      tools: [
        {
          pluginId: TRUSTED_ENGRAM_PLUGIN_ID,
          pluginInstance: trustedPluginInstance,
          names: registeredNames,
          optional: false,
          source: "/test/team-orchestration/index.ts",
          factory: () => registeredNames.map((name) => createTool(name)),
        },
      ],
      diagnostics: [],
    } as never);

    const transformed = createOpenClawCodingTools({
      agentId: "engram",
      sessionKey: "agent:engram:sleep:test-memory:run-1",
      workspaceDir: "/test/workspace",
      agentDir: "/test/agent",
      config: {
        plugins: {
          enabled: true,
          allow: [TRUSTED_ENGRAM_PLUGIN_ID],
          load: { paths: ["/test/team-orchestration/index.ts"] },
        },
      },
      allowGatewaySubagentBinding: true,
      abortSignal: new AbortController().signal,
      modelProvider: "google-gemini-cli",
      modelId: "gemini-test",
    });
    const runtimeTools = sanitizeToolsForGoogle({
      tools: transformed,
      provider: "google-gemini-cli",
    });
    expect(runtimeTools.map((tool) => tool.name)).toEqual(ENGRAM_NATIVE_TOOL_NAMES);

    const duplicate = { ...runtimeTools[0]!, name: "context_search" };
    expect(() =>
      clampEngramTools({
        agentId: "engram",
        tools: [duplicate, ...runtimeTools],
        canonicalPromptAvailable: true,
      }),
    ).toThrow("engram_tool_surface_unavailable:duplicate:context_search");
  });
});
