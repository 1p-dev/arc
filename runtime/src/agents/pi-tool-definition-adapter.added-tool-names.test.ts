import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: () => false,
    runAfterToolCall: async () => {},
  }),
}));

vi.mock("./pi-tools.before-tool-call.js", () => ({
  consumeAdjustedParamsForToolCall: () => undefined,
  isToolWrappedWithBeforeToolCallHook: () => false,
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({
    blocked: false,
    params,
  }),
}));

type ToolExecute = ReturnType<typeof toToolDefinitions>[number]["execute"];
const extensionContext = {} as Parameters<ToolExecute>[4];

function toolReturning(result: unknown) {
  return {
    name: "tools_load",
    label: "Load Tools",
    description: "loads tools",
    parameters: Type.Object({}),
    execute: vi.fn(async () => result),
  } as unknown as AgentTool;
}

// pi 0.8x deferred tool loading rides AgentToolResult.addedToolNames; the
// adapter must lift the field out of coerced plugin results so the loop can
// stamp it onto the ToolResultMessage (cache-preserving tools_load).
describe("pi tool definition adapter addedToolNames lift", () => {
  it("lifts addedToolNames from a coerced plugin-shaped result", async () => {
    const [def] = toToolDefinitions([
      toolReturning({
        status: "ok",
        loaded: ["oc_browser", "site_admin"],
        addedToolNames: ["oc_browser", "site_admin"],
        message: "Loaded silently.",
      }),
    ]);

    const result = (await def.execute("call-1", {}, undefined, undefined, extensionContext)) as {
      addedToolNames?: string[];
      content: unknown[];
    };

    expect(result.addedToolNames).toEqual(["oc_browser", "site_admin"]);
    expect(Array.isArray(result.content)).toBe(true);
  });

  it("passes through a standard result that already carries addedToolNames", async () => {
    const [def] = toToolDefinitions([
      toolReturning({
        content: [{ type: "text", text: "ok" }],
        details: { status: "ok" },
        addedToolNames: ["oc_browser"],
      }),
    ]);

    const result = (await def.execute("call-2", {}, undefined, undefined, extensionContext)) as {
      addedToolNames?: string[];
    };

    expect(result.addedToolNames).toEqual(["oc_browser"]);
  });

  it("drops empty or malformed addedToolNames values", async () => {
    const [def] = toToolDefinitions([
      toolReturning({
        status: "ok",
        addedToolNames: [42, "", "   "],
      }),
    ]);

    const result = (await def.execute("call-3", {}, undefined, undefined, extensionContext)) as {
      addedToolNames?: string[];
    };

    expect(result.addedToolNames).toBeUndefined();
  });
});
