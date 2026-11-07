import { describe, expect, it } from "vitest";
import type { AnyAgentTool } from "../../tools/common.js";
import { resolveTurnToolPlan, type ToolVisibilityTurnInputs } from "../../tools/policy/turn-allow-list.js";
import { splitBundleMcpTools, withLoadableMcpTools } from "./bundle-mcp-turn.js";

const tool = (name: string) => ({ name }) as AnyAgentTool;
const RUNTIME = {
  tools: ["publish", "stats", "always_on", "server_prompt"].map(tool),
  residentToolNames: new Set(["always_on", "server_prompt"]),
};

function inputs(overrides: Partial<ToolVisibilityTurnInputs> = {}): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["read"], hinted: [] },
    allowlist: ["read", "tools_load"],
    toolPolicy: { profile: "full" },
    loadedTools: [],
    registryToolNames: ["read", "tools_load"],
    modeForcedTools: [],
    ...overrides,
  };
}

describe("a run's MCP tools for the turn", () => {
  it("keeps the resident ones apart and the rest loadable, cut to what the agent's policy leaves", () => {
    const split = splitBundleMcpTools(RUNTIME, inputs({ toolPolicy: { deny: ["stats"] } }));
    expect(split.resident.map((t) => t.name)).toEqual(["always_on", "server_prompt"]);
    expect(split.loadable.map((t) => t.name)).toEqual(["publish"]);
  });

  it("treats a runtime that names no resident tools as all loadable, and no runtime as nothing", () => {
    expect(splitBundleMcpTools({ tools: [tool("publish")] }, undefined).loadable.map((t) => t.name)).toEqual([
      "publish",
    ]);
    expect(splitBundleMcpTools(undefined, inputs())).toEqual({ resident: [], loadable: [] });
  });

  it("lets a session's load of one into the kernel on a model without a declared universe", () => {
    const withMcp = withLoadableMcpTools(inputs({ loadedTools: ["publish"] }), [tool("publish"), tool("stats")]);
    expect(resolveTurnToolPlan(withMcp!).enabled).toBe(false);
    expect(withMcp?.allowlist).toEqual(["read", "tools_load", "publish", "stats"]);
    expect(withMcp?.registryToolNames).toEqual(["read", "tools_load", "publish", "stats"]);
  });

  it("declares them deferred on a model with a declared universe, like any loadable tool", () => {
    const withMcp = withLoadableMcpTools(inputs(), [tool("publish"), tool("stats")]);
    const plan = resolveTurnToolPlan(withMcp!, { supportsDeferredToolUniverse: true, senderIsOwner: true });
    expect(plan.deferred).toEqual(expect.arrayContaining(["publish", "stats"]));
    expect(plan.kernel).not.toContain("publish");
  });

  it("changes nothing for a run without MCP tools", () => {
    const plain = inputs();
    expect(withLoadableMcpTools(plain, [])).toBe(plain);
    expect(withLoadableMcpTools(undefined, [tool("publish")])).toBeUndefined();
  });
});
