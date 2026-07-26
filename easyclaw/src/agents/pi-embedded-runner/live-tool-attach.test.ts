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
