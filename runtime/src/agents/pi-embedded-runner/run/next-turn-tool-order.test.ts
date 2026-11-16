import { describe, expect, it } from "vitest";
import type { ToolVisibilityTurnInputs } from "../../tools/policy/turn-allow-list.js";
import { nextTurnToolNames } from "./next-turn-tool-order.js";

// The names a session's next turn renders once it has loaded what this run
// attached: the decider's allow list over the run's universe, then the bundle
// tools. Live attach orders the live array by it (live-tool-attach.ts).

function inputs(over: Partial<ToolVisibilityTurnInputs> = {}): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["read", "tools_load"], hinted: [] },
    allowlist: null,
    toolPolicy: { profile: "full" },
    loadedTools: ["mid"],
    registryToolNames: ["alpha", "mid", "read", "speak", "tools_load", "zeta"],
    modeForcedTools: [],
    ...over,
  };
}

const RUN_TOOLS = ["read", "tools_load", "alpha", "mid", "zeta", "speak"];

function namesFor(params: Partial<Parameters<typeof nextTurnToolNames>[0]> = {}) {
  const turnInputs = params.inputs === undefined && !("inputs" in params) ? inputs() : params.inputs;
  return nextTurnToolNames({
    inputs: turnInputs,
    options: {},
    attached: [],
    toolsPhaseResult: { toolVisibilityInputs: turnInputs },
    runToolNames: RUN_TOOLS,
    bundleToolNames: ["mcp_resident", "lsp_hover"],
    ...params,
  });
}

describe("nextTurnToolNames", () => {
  it("renders the kernel, the session's loads with this run's sorted inside it, then the bundle tools", () => {
    expect(namesFor({ attached: ["zeta", "alpha"] })).toEqual([
      "read",
      "tools_load",
      "alpha",
      "mid",
      "zeta",
      "mcp_resident",
      "lsp_hover",
    ]);
  });

  it("keeps a mode-forced tool after the loads", () => {
    const voice = inputs({ modeForcedTools: ["speak"] });

    expect(namesFor({ inputs: voice, toolsPhaseResult: { toolVisibilityInputs: voice }, attached: ["alpha"] })).toEqual(
      ["read", "tools_load", "alpha", "mid", "speak", "mcp_resident", "lsp_hover"],
    );
  });

  it("leaves out what the turn's filters leave out: a plugin's deny, a name the run has no tool for", () => {
    expect(
      namesFor({
        attached: ["alpha", "ghost"],
        toolsPhaseResult: { toolVisibilityInputs: inputs(), tools: { deny: ["mid"] } },
      }),
    ).toEqual(["read", "tools_load", "alpha", "mcp_resident", "lsp_hover"]);
  });

  it("has no order to give without the decider's inputs, or with an empty decision", () => {
    expect(namesFor({ inputs: undefined, toolsPhaseResult: undefined })).toBeUndefined();
    const empty = inputs({ effective: { forceLoaded: [], hinted: [] }, loadedTools: [] });
    expect(namesFor({ inputs: empty, toolsPhaseResult: { toolVisibilityInputs: empty } })).toBeUndefined();
  });
});
