import { describe, expect, it, vi } from "vitest";
import { createLiveToolAttach, orderLikeNextTurn } from "./live-tool-attach.js";
import { createRunToolPlan } from "./run-tool-plan.js";

// A tool loaded mid-turn joins the live array where the next turn renders it
// (run/next-turn-tool-order.ts), so the next turn and a compaction read the
// provider's cache. These cases pin the attach's side of it; the parity with
// the attempt's own rendering is attempt.live-attach-order.test.ts.

type TestTool = { name: string; execute?: (...args: unknown[]) => unknown };

const tool = (name: string): TestTool => ({ name, execute: async () => ({ content: [] }) });
const names = (tools: readonly TestTool[]) => tools.map((entry) => entry.name);

/** The kernel, the session's loads sorted inside it, then the bundle tools: as the next turn renders them. */
function rendering(loaded: readonly string[]): string[] {
  return ["read", "tools_load", ...[...new Set(loaded)].toSorted(), "mcp_resident", "lsp_hover"];
}

function setup(params: {
  live: string[];
  universe?: string[];
  order?: (attached: readonly string[]) => readonly string[] | undefined;
  toolPlan?: ReturnType<typeof createRunToolPlan>;
}) {
  const universe = (params.universe ?? ["alpha", "beta", "gamma", "delta"]).map(tool);
  const order = vi.fn(params.order ?? ((attached: readonly string[]) => rendering(["beta", ...attached])));
  const attach = createLiveToolAttach<TestTool>({
    resolveDefs: (wanted) => universe.filter((entry) => wanted.includes(entry.name)),
    allowedToolNames: new Set(params.live),
    loadableToolNames: new Set(universe.map((entry) => entry.name)),
    nextTurnToolOrder: order,
    ...(params.toolPlan ? { toolPlan: params.toolPlan } : {}),
    runId: "run-order",
  });
  const agent = { state: { tools: params.live.map(tool) } };
  attach.setAgent(agent);
  const load = async (added: string[], extra: Record<string, unknown> = {}) => {
    const [toolsLoad] = attach.wrapTools([
      { name: "tools_load", execute: async () => ({ status: "ok", addedToolNames: added, ...extra }) },
    ]);
    if (!toolsLoad?.execute) {
      throw new Error("tools_load missing from the wrapped set");
    }
    return await (toolsLoad.execute as () => Promise<unknown>)();
  };
  return { agent, load, order };
}

/** The live array of a turn that rendered the kernel with `beta` loaded, then its bundle tools. */
const LIVE = ["read", "tools_load", "beta", "mcp_resident", "lsp_hover"];

describe("orderLikeNextTurn", () => {
  it("puts the rendered tools in the rendering's order, after the tools before them and before the rest", () => {
    const tools = ["ext_tool", "read", "gamma", "lsp_hover", "alpha", "client_tool"].map(tool);

    expect(names(orderLikeNextTurn(tools, ["read", "alpha", "gamma", "lsp_hover"]))).toEqual([
      "ext_tool",
      "read",
      "alpha",
      "gamma",
      "lsp_hover",
      "client_tool",
    ]);
  });

  it("adds and drops nothing, and leaves an array the rendering does not name as it is", () => {
    const tools = ["b", "a", "c"].map(tool);

    expect(names(orderLikeNextTurn(tools, ["x", "y"]))).toEqual(["b", "a", "c"]);
    expect(orderLikeNextTurn(tools, ["c", "a", "b", "c"])).toHaveLength(3);
    expect(names(orderLikeNextTurn(tools, ["c", "a", "b", "c"]))).toEqual(["c", "a", "b"]);
  });
});

describe("a live attach that knows the next turn's order", () => {
  it("puts one load where the next turn renders it, ahead of the bundle tools", async () => {
    const { agent, load, order } = setup({ live: LIVE });

    await load(["alpha"]);

    expect(names(agent.state.tools)).toEqual(rendering(["alpha", "beta"]));
    expect(order).toHaveBeenCalledWith(["alpha"]);
  });

  it("puts several tools loaded at once where the next turn renders them", async () => {
    const { agent, load } = setup({ live: LIVE });

    await load(["delta", "alpha", "gamma"]);

    expect(names(agent.state.tools)).toEqual(rendering(["alpha", "beta", "delta", "gamma"]));
  });

  it("orders every load of the run, not only the latest", async () => {
    const { agent, load, order } = setup({ live: LIVE });

    await load(["gamma"]);
    await load(["alpha"]);

    expect(order).toHaveBeenLastCalledWith(["gamma", "alpha"]);
    expect(names(agent.state.tools)).toEqual(rendering(["alpha", "beta", "gamma"]));
  });

  it("leaves the array alone for a load of a tool already there, and asks no order", async () => {
    const { agent, load, order } = setup({ live: LIVE });
    const before = agent.state.tools;

    await load([], { alreadyPresent: ["beta"], details: { alreadyPresent: ["beta"] } });
    await load(["beta"]);

    expect(agent.state.tools).toBe(before);
    expect(order).not.toHaveBeenCalled();
  });

  it("keeps the tools before the rendered ones (an extension's) and after them (a client's) where they are", async () => {
    const { agent, load } = setup({ live: ["ext_tool", ...LIVE, "client_tool"] });

    await load(["alpha"]);

    expect(names(agent.state.tools)).toEqual(["ext_tool", ...rendering(["alpha", "beta"]), "client_tool"]);
  });

  it("appends a name the next turn will not render, as before", async () => {
    const { agent, load } = setup({
      live: LIVE,
      order: (attached) => rendering(["beta", ...attached.filter((name) => name !== "delta")]),
    });

    await load(["delta", "alpha"]);

    expect(names(agent.state.tools)).toEqual([...rendering(["alpha", "beta"]), "delta"]);
  });

  it("appends at the end, as before, when the order is unknown or cannot be read, and still attaches", async () => {
    const unknown = setup({ live: LIVE, order: () => undefined });
    await unknown.load(["alpha"]);
    expect(names(unknown.agent.state.tools)).toEqual([...LIVE, "alpha"]);

    const broken = setup({
      live: LIVE,
      order: () => {
        throw new Error("decider failed");
      },
    });
    await broken.load(["alpha"]);
    expect(names(broken.agent.state.tools)).toEqual([...LIVE, "alpha"]);
  });

  it("adds nothing it could not resolve", async () => {
    const { agent, load } = setup({ live: LIVE });

    await load(["alpha", "not_in_universe"]);

    expect(names(agent.state.tools)).toEqual(rendering(["alpha", "beta"]));
  });

  it("on a declared universe appends nothing and moves nothing, and asks no order", async () => {
    const plan = createRunToolPlan({
      kernel: ["read", "tools_load"],
      deferred: ["alpha", "beta", "gamma"],
      enabled: true,
      fingerprint: "fixture",
    });
    const live = ["read", "tools_load", "mcp_resident", "alpha", "beta", "gamma"];
    const { agent, load, order } = setup({ live, toolPlan: plan });
    const before = agent.state.tools;

    await load(["gamma", "alpha"]);

    expect(agent.state.tools).toBe(before);
    expect(order).not.toHaveBeenCalled();
  });
});
