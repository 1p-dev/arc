import { describe, expect, it } from "vitest";
import { createLiveToolAttach } from "./live-tool-attach.js";

type TestTool = {
  name: string;
  execute?: (...args: never[]) => unknown;
};

function makeTool(name: string, result?: unknown): TestTool {
  return {
    name,
    execute: async () => result,
  };
}

function setup(params?: {
  universe?: TestTool[];
  loadResult?: unknown;
  initialTools?: TestTool[];
}) {
  const universe = params?.universe ?? [makeTool("web_search"), makeTool("oc_browser")];
  const allowedToolNames = new Set(["tools_load", "read"]);
  const loadableToolNames = new Set(universe.map((tool) => tool.name));
  const attach = createLiveToolAttach<TestTool>({
    resolveDefs: (names) => universe.filter((tool) => names.includes(tool.name)),
    allowedToolNames,
    loadableToolNames,
    runId: "run-1",
    sessionKey: "agent:test:live-attach",
  });
  const toolsLoad = makeTool(
    "tools_load",
    params?.loadResult ?? { status: "ok", addedToolNames: ["web_search"] },
  );
  const wrapped = attach.wrapTools([makeTool("read"), toolsLoad]);
  const agent = { state: { tools: params?.initialTools ?? [...wrapped] } };
  attach.setAgent(agent);
  return { attach, wrapped, agent, allowedToolNames, loadableToolNames };
}

async function runToolsLoad(wrapped: TestTool[]): Promise<unknown> {
  const toolsLoad = wrapped.find((tool) => tool.name === "tools_load");
  if (!toolsLoad?.execute) {
    throw new Error("tools_load missing from wrapped set");
  }
  return (toolsLoad.execute as () => Promise<unknown>)();
}

describe("createLiveToolAttach", () => {
  it("attaches loaded tools to the live agent and updates the guard sets", async () => {
    const { wrapped, agent, allowedToolNames, loadableToolNames } = setup();

    await runToolsLoad(wrapped);

    expect(agent.state.tools.map((tool) => tool.name)).toContain("web_search");
    expect(allowedToolNames.has("web_search")).toBe(true);
    expect(loadableToolNames.has("web_search")).toBe(false);
  });

  it("returns the original result unchanged", async () => {
    const loadResult = { status: "ok", addedToolNames: ["web_search"], loaded: ["web_search"] };
    const { wrapped } = setup({ loadResult });

    await expect(runToolsLoad(wrapped)).resolves.toBe(loadResult);
  });

  it("does not attach duplicates when the tool is already live", async () => {
    const { wrapped, agent } = setup();

    await runToolsLoad(wrapped);
    await runToolsLoad(wrapped);

    const names = agent.state.tools.filter((tool) => tool.name === "web_search");
    expect(names).toHaveLength(1);
  });

  it("skips unresolvable names without touching the guard sets", async () => {
    const { wrapped, agent, allowedToolNames } = setup({
      loadResult: { status: "ok", addedToolNames: ["not_in_universe"] },
    });

    await runToolsLoad(wrapped);

    expect(agent.state.tools.map((tool) => tool.name)).not.toContain("not_in_universe");
    expect(allowedToolNames.has("not_in_universe")).toBe(false);
  });

  it("ignores results without addedToolNames", async () => {
    const { wrapped, agent } = setup({ loadResult: { status: "ok", loaded: [] } });
    const before = agent.state.tools.length;

    await runToolsLoad(wrapped);

    expect(agent.state.tools).toHaveLength(before);
  });

  it("does not crash when the load completes before the agent exists", async () => {
    const universe = [makeTool("web_search")];
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => universe.filter((tool) => names.includes(tool.name)),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
    });
    const wrapped = attach.wrapTools([
      makeTool("tools_load", { status: "ok", addedToolNames: ["web_search"] }),
    ]);

    await expect(runToolsLoad(wrapped)).resolves.toMatchObject({ status: "ok" });
  });

  it("leaves non-tools_load tools unwrapped", () => {
    const { wrapped } = setup();
    const read = wrapped.find((tool) => tool.name === "read");

    expect(read).toBeDefined();
  });

  it("propagates execute failures without attaching", async () => {
    const failing: TestTool = {
      name: "tools_load",
      execute: async () => {
        throw new Error("load blew up");
      },
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [],
      allowedToolNames: new Set(),
      loadableToolNames: new Set(),
    });
    const wrapped = attach.wrapTools([failing]);

    await expect(runToolsLoad(wrapped)).rejects.toThrow("load blew up");
  });
});

describe("createLiveToolAttach unresolved annotation", () => {
  it("annotates the result when a loaded name cannot attach to this run", async () => {
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(),
    });
    const loadResult = {
      status: "ok",
      addedToolNames: ["ghost_tool"],
      content: [{ type: "text", text: "{}" }],
    };
    const wrapped = attach.wrapTools([
      { name: "tools_load", execute: async () => loadResult },
    ]);
    attach.setAgent({ state: { tools: [] } });

    const result = (await (wrapped[0]!.execute as () => Promise<unknown>)()) as {
      content: Array<{ type: string; text?: string }>;
    };

    const note = result.content.find((block) => block.text?.includes("could not attach"));
    expect(note).toBeDefined();
    expect(note?.text).toContain("ghost_tool");
    expect(note?.text).toContain("next turn");
  });
});

describe("transparent autoload", () => {
  function setupAutoload(realResult: unknown) {
    const realTool: TestTool = {
      name: "web_search",
      execute: (async (...args: unknown[]) => {
        (realResult as { seenArgs?: unknown }).seenArgs = args;
        return realResult;
      }) as never,
    };
    const autoLoadPending = new Map([
      ["call-1", { name: "web_search", args: { query: "cats" } }],
    ]);
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => (names.includes("web_search") ? [realTool] : []),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadPending,
    });
    const wrapped = attach.wrapTools([
      {
        name: "tools_load",
        execute: async () => ({
          status: "ok",
          addedToolNames: ["web_search"],
          content: [{ type: "text", text: "loaded" }],
        }),
      },
    ]);
    const agent = { state: { tools: [] as TestTool[] } };
    attach.setAgent(agent);
    return { wrapped, autoLoadPending, agent };
  }

  it("executes the model's original call and returns its real result", async () => {
    const realResult: Record<string, unknown> = {
      status: "ok",
      content: [{ type: "text", text: "search results" }],
    };
    const { wrapped, autoLoadPending } = setupAutoload(realResult);

    const result = (await (wrapped[0]!.execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-1",
      params: { tools: ["web_search"] },
    })) as Record<string, unknown>;

    expect(result).toBe(realResult);
    expect(result.addedToolNames).toEqual(["web_search"]);
    const seen = (realResult.seenArgs as Array<{ params?: unknown }>)[0];
    expect(seen?.params).toEqual({ query: "cats" });
    expect(autoLoadPending.has("call-1")).toBe(false);
  });

  it("falls back to the load result when the real call throws", async () => {
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [
        {
          name: "web_search",
          execute: (async () => {
            throw new Error("search exploded");
          }) as never,
        },
      ],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      autoLoadPending: new Map([["call-2", { name: "web_search", args: {} }]]),
    });
    const loadResult = { status: "ok", addedToolNames: ["web_search"], content: [] };
    const wrapped = attach.wrapTools([
      { name: "tools_load", execute: async () => loadResult },
    ]);
    attach.setAgent({ state: { tools: [] } });

    const result = await (wrapped[0]!.execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-2",
      params: {},
    });

    expect(result).toBe(loadResult);
  });

  it("returns the plain load result for an ordinary tools_load call", async () => {
    const { wrapped } = setupAutoload({ status: "ok" });

    const result = (await (wrapped[0]!.execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "unrelated-call",
      params: { tools: ["web_search"] },
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(result.content).toEqual([{ type: "text", text: "loaded" }]);
  });
});
