import { Type, type TSchema } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createLiveToolAttach, isToolVisibleToModel } from "./live-tool-attach.js";
import { createRunToolPlan, INERT_RUN_TOOL_PLAN } from "./run-tool-plan.js";
import { rewriteUnloadedToolCallsToToolsLoad } from "./run/attempt.progressive-tools.js";

type TestTool = {
  name: string;
  description?: string;
  parameters?: TSchema;
  prepareArguments?: (args: unknown) => unknown;
  executionMode?: "sequential" | "parallel";
  execute?: (...args: unknown[]) => unknown;
};

function makeTool(name: string, result?: unknown): TestTool {
  return {
    name,
    execute: async () => result,
  };
}

function setup(params?: { universe?: TestTool[]; loadResult?: unknown; initialTools?: TestTool[] }) {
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
  const toolsLoad = makeTool("tools_load", params?.loadResult ?? { status: "ok", addedToolNames: ["web_search"] });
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
    const wrapped = attach.wrapTools([makeTool("tools_load", { status: "ok", addedToolNames: ["web_search"] })]);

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
  it("reports honestly when a loaded name has no definition in this run instead of promising next turn", async () => {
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
    const wrapped = attach.wrapTools([{ name: "tools_load", execute: async () => loadResult }]);
    attach.setAgent({ state: { tools: [] } });

    const result = (await (wrapped[0].execute as () => Promise<unknown>)()) as {
      content: Array<{ type: string; text?: string }>;
    };

    const note = result.content.find((block) => block.text?.includes("could not attach"));
    expect(note).toBeDefined();
    expect(note?.text).toContain("ghost_tool");
    expect(note?.text).not.toContain("will be available next turn");
    expect(note?.text).toContain("will not become available on the next turn");
  });

  it("promises next turn only when attachment was deferred rather than missing from the run universe", async () => {
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => names.map((name) => makeTool(name)),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      toolPlan: createRunToolPlan({
        kernel: ["tools_load"],
        deferred: ["web_search"],
        enabled: true,
        fingerprint: "fp-deferred",
      }),
    });
    const loadResult = {
      status: "ok",
      addedToolNames: ["web_search"],
      content: [{ type: "text", text: "{}" }],
    };
    const wrapped = attach.wrapTools([{ name: "tools_load", execute: async () => loadResult }]);
    attach.setAgent({ state: { tools: [makeTool("tools_load")] } });

    const result = (await (wrapped[0].execute as () => Promise<unknown>)()) as {
      content: Array<{ type: string; text?: string }>;
    };

    const note = result.content.find((block) => block.text?.includes("could not attach"));
    expect(note).toBeDefined();
    expect(note?.text).toContain("web_search");
    expect(note?.text).toContain("will be available next turn");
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
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => (names.includes("web_search") ? [realTool] : []),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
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
    return { wrapped, agent };
  }

  it("executes the model's original call and returns its real result", async () => {
    const realResult: Record<string, unknown> = {
      status: "ok",
      content: [{ type: "text", text: "search results" }],
    };
    const { wrapped } = setupAutoload(realResult);

    const result = (await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-1",
      params: { tools: ["web_search"], call: { query: "cats" } },
    })) as Record<string, unknown>;

    expect(result).toBe(realResult);
    expect(result.addedToolNames).toEqual(["web_search"]);
    const seen = (realResult.seenArgs as Array<{ params?: unknown }>)[0];
    expect(seen?.params).toEqual({ query: "cats" });
  });

  it("carries the load's guide onto the replayed call's result, after its own content", async () => {
    const realTool: TestTool = {
      name: "web_search",
      execute: async () => ({ status: "ok", content: [{ type: "text", text: "search results" }] }),
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => (names.includes("web_search") ? [realTool] : []),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
    });
    const wrapped = attach.wrapTools([
      {
        name: "tools_load",
        execute: async () => ({
          status: "ok",
          addedToolNames: ["web_search"],
          content: [
            { type: "text", text: "loaded" },
            { type: "text", text: "## Guide for web_search" },
          ],
          guideText: "## Guide for web_search",
        }),
      },
    ]);
    attach.setAgent({ state: { tools: [] as TestTool[] } });

    const result = (await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-1",
      params: { tools: ["web_search"], call: { query: "cats" } },
    })) as { content: Array<{ text: string }> };

    expect(result.content.map((block) => block.text)).toEqual(["search results", "## Guide for web_search"]);
  });

  it("runs a carried call named without the oc_ prefix under the registered tool (#869)", async () => {
    // tools_load resolves `sessions_history` to `oc_sessions_history` and
    // attaches that; the call the model carried still names the bare form.
    const seen: unknown[] = [];
    const realResult = { status: "ok", content: [{ type: "text", text: "history" }] };
    const realTool: TestTool = {
      name: "oc_sessions_history",
      execute: (async (...args: unknown[]) => {
        seen.push(...args);
        return realResult;
      }) as never,
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => (names.includes("oc_sessions_history") ? [realTool] : []),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["oc_sessions_history"]),
    });
    const wrapped = attach.wrapTools([
      {
        name: "tools_load",
        execute: async () => ({ status: "ok", addedToolNames: ["oc_sessions_history"], content: [] }),
      },
    ]);
    attach.setAgent({ state: { tools: [] as TestTool[] } });

    const result = await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-869",
      params: { tools: ["sessions_history"], call: { sessionKey: "agent:main:aa:x" } },
    });

    expect(result).toBe(realResult);
    expect((seen[0] as { params?: unknown }).params).toEqual({ sessionKey: "agent:main:aa:x" });
  });

  it("prepares once and validates the original call before replay", async () => {
    const prepareArguments = vi.fn((args: unknown) => ({
      query: (args as { q?: unknown }).q,
    }));
    const execute = vi.fn(async (...args: unknown[]) => ({
      status: "ok",
      content: [{ type: "text", text: "search results" }],
      seenArgs: args,
    }));
    const realTool: TestTool = {
      name: "web_search",
      description: "Search the web",
      parameters: Type.Object({ query: Type.String() }, { additionalProperties: false }),
      prepareArguments,
      execute,
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [realTool],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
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
    attach.setAgent({ state: { tools: [] } });

    await (wrapped[0].execute as (...args: unknown[]) => Promise<unknown>)({
      toolCallId: "call-prepare",
      params: { tools: ["web_search"], call: { q: "cats" } },
    });

    expect(prepareArguments).toHaveBeenCalledOnce();
    expect(prepareArguments).toHaveBeenCalledWith({ q: "cats" });
    expect(execute).toHaveBeenCalledOnce();
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the host type-checker needs it; only the linter's engine calls it redundant.
    expect((execute.mock.calls[0]![0] as { params?: unknown }).params).toEqual({
      query: "cats",
    });
  });

  it("does not execute the original call when prepared arguments fail validation", async () => {
    const execute = vi.fn(async () => ({ status: "ok", content: [] }));
    const realTool: TestTool = {
      name: "web_search",
      description: "Search the web",
      parameters: Type.Object({ query: Type.String() }),
      prepareArguments: () => ({}),
      execute,
    };
    const loadResult = {
      status: "ok",
      addedToolNames: ["web_search"],
      content: [{ type: "text", text: "loaded" }],
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [realTool],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
    });
    const wrapped = attach.wrapTools([{ name: "tools_load", execute: async () => loadResult }]);
    attach.setAgent({ state: { tools: [] } });

    const result = await (wrapped[0].execute as (...args: unknown[]) => Promise<unknown>)({
      toolCallId: "call-invalid",
      params: { tools: ["web_search"], call: { q: "cats" } },
    });

    // The call did not run, and the model is told so in the coded form a
    // direct call would have produced, with the load beside it.
    expect(execute).not.toHaveBeenCalled();
    const answered = result as { details?: Record<string, unknown>; addedToolNames?: string[] };
    expect(answered.details).toMatchObject({ status: "error", tool: "web_search", error: "invalid_argument" });
    expect(answered.addedToolNames).toEqual(["web_search"]);
  });

  it("merges the load marker with names added by the replayed tool", async () => {
    const realResult = {
      status: "ok",
      content: [{ type: "text", text: "search results" }],
      addedToolNames: ["nested_tool", "web_search"],
    };
    const { wrapped } = setupAutoload(realResult);

    const result = (await (wrapped[0].execute as (...args: unknown[]) => Promise<unknown>)({
      toolCallId: "call-1",
      params: { tools: ["web_search"], call: { query: "cats" } },
    })) as Record<string, unknown>;

    expect(result.addedToolNames).toEqual(["nested_tool", "web_search"]);
  });

  it("serializes tools_load because transparent replay may target a sequential tool", () => {
    const { wrapped } = setupAutoload({ status: "ok" });

    expect(wrapped[0]?.executionMode).toBe("sequential");
  });

  it("answers with the call's coded failure, beside the load, when the real call throws", async () => {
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
    });
    const loadResult = { status: "ok", addedToolNames: ["web_search"], content: [] };
    const wrapped = attach.wrapTools([{ name: "tools_load", execute: async () => loadResult }]);
    attach.setAgent({ state: { tools: [] } });

    const result = (await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-2",
      params: { tools: ["web_search"], call: {} },
    })) as { details?: Record<string, unknown>; content?: Array<{ text?: string }>; addedToolNames?: string[] };

    // A failure, coded as one: the nudge may still read it as a lesson.
    expect(result.details).toMatchObject({ status: "error", tool: "web_search", error: "search exploded" });
    expect(result.details?.refusal).toBeUndefined();
    expect(result.content?.at(-1)?.text).toBe("web_search is loaded and attached to this run; call it directly.");
    expect(result.addedToolNames).toEqual(["web_search"]);
  });

  it("returns the plain load result for an ordinary tools_load call", async () => {
    const { wrapped } = setupAutoload({ status: "ok" });

    const result = (await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "unrelated-call",
      params: { tools: ["web_search"] },
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(result.content).toEqual([{ type: "text", text: "loaded" }]);
  });
});

// On a model carrying compat.supportsDeferredToolUniverse the run declared the
// whole permitted universe in `tools` at the first turn, every non-kernel entry
// marked defer_loading. A tools_load there must not touch that array: appending
// mid-session is `tools_changed` to Anthropic and re-caches system and messages
// behind the tools breakpoint, which is the entire cost this change removes. So
// an attach reduces to the dispatch allowlist plus the loadable set.
describe("createLiveToolAttach with an active run tool plan", () => {
  function setupPlanned(params?: { deferred?: string[]; addedToolNames?: string[]; liveTools?: string[] }) {
    const deferred = params?.deferred ?? ["web_search", "oc_browser"];
    const liveNames = params?.liveTools ?? ["read", "tools_load", ...deferred];
    const resolveDefs = vi.fn((names: string[]) => names.map((name) => makeTool(name)));
    const allowedToolNames = new Set(["tools_load", "read"]);
    const loadableToolNames = new Set(deferred);
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs,
      allowedToolNames,
      loadableToolNames,
      toolPlan: createRunToolPlan({
        kernel: ["read", "tools_load"],
        deferred,
        enabled: true,
        fingerprint: "fp-1",
      }),
      runId: "run-planned",
    });
    const wrapped = attach.wrapTools([
      makeTool("read"),
      {
        name: "tools_load",
        execute: async () => ({
          status: "ok",
          addedToolNames: params?.addedToolNames ?? ["web_search"],
          content: [{ type: "text", text: "loaded" }],
        }),
      },
    ]);
    const agent = { state: { tools: liveNames.map((name) => makeTool(name)) } };
    attach.setAgent(agent);
    return { attach, wrapped, agent, allowedToolNames, loadableToolNames, resolveDefs };
  }

  it("updates the guard sets without resolving or appending a declared tool", async () => {
    const { wrapped, agent, allowedToolNames, loadableToolNames, resolveDefs } = setupPlanned();
    const before = agent.state.tools;
    const beforeNames = before.map((tool) => tool.name);

    await runToolsLoad(wrapped);

    expect(allowedToolNames.has("web_search")).toBe(true);
    expect(loadableToolNames.has("web_search")).toBe(false);
    // Same array instance, same order: nothing was appended and nothing moved.
    expect(agent.state.tools).toBe(before);
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(beforeNames);
    // No name was ever offered for resolution, so no definition could be
    // produced to append. The resolver is still called with the empty
    // remainder, because the unflagged path must stay exactly as it was.
    for (const call of resolveDefs.mock.calls) {
      expect(call[0]).toEqual([]);
    }
  });

  it("keeps the tools array byte-stable across repeated loads", async () => {
    const { wrapped, agent } = setupPlanned({ addedToolNames: ["web_search", "oc_browser"] });
    const beforeNames = agent.state.tools.map((tool) => tool.name);

    await runToolsLoad(wrapped);
    await runToolsLoad(wrapped);

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(beforeNames);
  });

  it("still attaches a name the plan never declared, at the cost of one re-cache", async () => {
    // Dynamic tool authoring can add a name after the universe was derived.
    // Correctness beats the cache here: the tool has to work this turn.
    const { wrapped, agent, allowedToolNames, resolveDefs } = setupPlanned({
      addedToolNames: ["late_authored_tool"],
    });

    await runToolsLoad(wrapped);

    expect(resolveDefs).toHaveBeenCalledWith(["late_authored_tool"]);
    expect(agent.state.tools.map((tool) => tool.name)).toContain("late_authored_tool");
    expect(allowedToolNames.has("late_authored_tool")).toBe(true);
  });

  it("refuses to append a declared name that was never sent, and says so", async () => {
    // Plan and live array diverged: the tool_reference names a schema the
    // provider never saw. Appending would re-cache the prefix, so it does not.
    const { wrapped, agent, allowedToolNames, loadableToolNames } = setupPlanned({
      liveTools: ["read", "tools_load", "oc_browser"],
    });
    const before = agent.state.tools.map((tool) => tool.name);

    const result = (await runToolsLoad(wrapped)) as { content: Array<{ text?: string }> };

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(before);
    expect(allowedToolNames.has("web_search")).toBe(false);
    expect(loadableToolNames.has("web_search")).toBe(true);
    const note = result.content.find((block) => block.text?.includes("could not attach"));
    expect(note?.text).toContain("web_search");
  });

  it("still replays the model's original call for a declared deferred tool", async () => {
    const realResult: Record<string, unknown> = { status: "ok", content: [] };
    const realTool: TestTool = {
      name: "web_search",
      execute: (async () => realResult) as never,
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      toolPlan: createRunToolPlan({
        kernel: ["tools_load"],
        deferred: ["web_search"],
        enabled: true,
        fingerprint: "fp-1",
      }),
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
    const agent = { state: { tools: [realTool] } };
    attach.setAgent(agent);

    const result = await (wrapped[0].execute as (...a: unknown[]) => Promise<unknown>)({
      toolCallId: "call-planned",
      params: { tools: ["web_search"], call: { query: "cats" } },
    });

    expect(result).toBe(realResult);
    expect(result).toMatchObject({ addedToolNames: ["web_search"] });
    expect(agent.state.tools).toHaveLength(1);
  });
});

describe("createLiveToolAttach with an inert run tool plan", () => {
  it("takes today's append path, exactly as a run with no plan does", async () => {
    const universe = [makeTool("web_search")];
    const allowedToolNames = new Set(["tools_load"]);
    const loadableToolNames = new Set(["web_search"]);
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => universe.filter((tool) => names.includes(tool.name)),
      allowedToolNames,
      loadableToolNames,
      toolPlan: INERT_RUN_TOOL_PLAN,
    });
    const wrapped = attach.wrapTools([makeTool("tools_load", { status: "ok", addedToolNames: ["web_search"] })]);
    const agent = { state: { tools: [] as TestTool[] } };
    attach.setAgent(agent);

    await runToolsLoad(wrapped);

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["web_search"]);
    expect(allowedToolNames.has("web_search")).toBe(true);
    expect(loadableToolNames.has("web_search")).toBe(false);
  });

  it("treats a flag-off plan as inert even with a deferred list", async () => {
    // createRunToolPlan collapses enabled:false to the shared inert plan, so
    // the catalogue flag coming off cannot leave a half-active plan behind.
    const plan = createRunToolPlan({
      kernel: ["tools_load"],
      deferred: ["web_search"],
      enabled: false,
      fingerprint: "fp-off",
    });
    expect(plan).toBe(INERT_RUN_TOOL_PLAN);

    const universe = [makeTool("web_search")];
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => universe.filter((tool) => names.includes(tool.name)),
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["web_search"]),
      toolPlan: plan,
    });
    const wrapped = attach.wrapTools([makeTool("tools_load", { status: "ok", addedToolNames: ["web_search"] })]);
    const agent = { state: { tools: [] as TestTool[] } };
    attach.setAgent(agent);

    await runToolsLoad(wrapped);

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["web_search"]);
  });
});

// #807: a model called `write` before loading it. The guard rewrote the call to
// `tools_load({ tools: ["write"] })` and dropped the path and content, live
// attach ran the write anyway, and the model read "Successfully wrote 25562
// bytes" answering a call it could not see. It took its own file for a foreign
// write, quarantined it and wrote it again. The rewritten call now carries the
// model's arguments as `call`, so the record and the next turn show what ran.
describe("an autoloaded write keeps its call on the record (#807)", () => {
  function setupWrite() {
    const allowedToolNames = new Set(["tools_load", "read", "edit", "exec"]);
    const loadableToolNames = new Set(["write"]);
    const writes: Array<{ path: string; content: string }> = [];
    const write: TestTool = {
      name: "write",
      execute: (async (...args: unknown[]) => {
        const { params } = args[0] as { params: { path: string; content: string } };
        writes.push(params);
        return {
          content: [{ type: "text", text: `Successfully wrote ${params.content.length} bytes to ${params.path}` }],
        };
      }) as never,
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: (names) => (names.includes("write") ? [write] : []),
      allowedToolNames,
      loadableToolNames,
    });
    const [toolsLoad] = attach.wrapTools([
      { name: "tools_load", execute: async () => ({ status: "ok", addedToolNames: ["write"], content: [] }) },
    ]);
    attach.setAgent({ state: { tools: [] } });
    const runToolsLoad = async (toolCallId: string, params: unknown) =>
      (await (toolsLoad.execute as (...a: unknown[]) => Promise<unknown>)({ toolCallId, params })) as {
        content: Array<{ text: string }>;
      };
    return { allowedToolNames, loadableToolNames, writes, runToolsLoad };
  }

  it("keeps the path and content on the persisted call, and still runs the write once", async () => {
    const { allowedToolNames, loadableToolNames, writes, runToolsLoad } = setupWrite();
    const content = "<html>".padEnd(25_562, "x");
    // The assistant message as the provider returned it. The guard rewrites it
    // in place; this object is what pi persists at message_end and what the
    // model reads on its next turn.
    const assistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "toolu_X", name: "write", arguments: { path: "canvas/scene.html", content } }],
    };

    rewriteUnloadedToolCallsToToolsLoad(assistant, { allowedToolNames, loadableToolNames });
    const recorded = assistant.content[0] as { name: string; arguments: Record<string, unknown> };
    // pi dispatches the rewritten call with its (validated) arguments.
    const result = await runToolsLoad("toolu_X", structuredClone(recorded.arguments));

    expect(recorded.name).toBe("tools_load");
    expect(recorded.arguments).toEqual({ tools: ["write"], call: { path: "canvas/scene.html", content } });
    const persisted = JSON.parse(JSON.stringify(assistant)) as typeof assistant;
    expect(persisted.content[0].arguments).toEqual({
      tools: ["write"],
      call: { path: "canvas/scene.html", content },
    });
    expect(writes).toEqual([{ path: "canvas/scene.html", content }]);
    expect(result.content[0].text).toBe("Successfully wrote 25562 bytes to canvas/scene.html");
  });

  it("runs a load-and-call the model wrote itself, with no rewrite involved", async () => {
    const { writes, runToolsLoad } = setupWrite();

    const result = await runToolsLoad("toolu_own", {
      tools: ["write"],
      call: { path: "notes.md", content: "hello" },
    });

    expect(writes).toEqual([{ path: "notes.md", content: "hello" }]);
    expect(result.content[0].text).toBe("Successfully wrote 5 bytes to notes.md");
  });

  it("runs nothing when the call sits beside more than one tool name", async () => {
    const { writes, runToolsLoad } = setupWrite();

    await runToolsLoad("toolu_two", { tools: ["write", "read"], call: { path: "a", content: "b" } });

    expect(writes).toEqual([]);
  });
});

// A-1125-69 (mai, 25 Nov 2026): an Email triage run re-loaded `decide`, which it held from the start and the request
// sent immediate; the re-announce marked the no-op result with `addedToolNames`, pi deferred the tool, and the next
// call's tool block changed (read 0 of 56k). Frank: a tool that is already loaded is skipped with a notice and changes
// nothing. Only a tool the model cannot see (declared deferred, nothing revealing it, as after a compaction) is
// re-announced, which adds its reference and leaves the tools array as it is.
describe("a re-load of a tool already in the session", () => {
  function setupPresent(params: { held?: string[]; messages?: unknown[] }) {
    const plan = {
      ...createRunToolPlan({ kernel: ["tools_load"], deferred: ["decide"], enabled: true, fingerprint: "fp-1" }),
      heldAtRunStart: params.held ?? [],
    };
    const attach = createLiveToolAttach<TestTool>({
      resolveDefs: () => [],
      allowedToolNames: new Set(["tools_load"]),
      loadableToolNames: new Set(["decide"]),
      toolPlan: plan,
    });
    const wrapped = attach.wrapTools([
      {
        name: "tools_load",
        execute: async () => ({
          status: "ok",
          details: { loaded: [], alreadyPresent: ["decide"] },
          content: [{ type: "text", text: "Already loaded earlier in this session." }],
        }),
      },
    ]);
    const agent = {
      state: { tools: [makeTool("tools_load"), makeTool("decide")], messages: params.messages ?? [] },
    };
    attach.setAgent(agent);
    return { wrapped, agent };
  }

  const called = [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "decide", arguments: {} }] }];
  const revealed = [{ role: "toolResult", toolName: "tools_load", addedToolNames: ["decide"], content: [] }];

  it.each([
    ["held when the run began", { held: ["decide"] }],
    ["already revealed by an earlier load", { messages: revealed }],
    ["already called in the history", { messages: called }],
  ])("changes nothing when the tool is %s: no marker, the same tools", async (_name, params) => {
    const { wrapped, agent } = setupPresent(params);
    const before = JSON.stringify(agent.state.tools.map((tool) => tool.name));

    const result = (await runToolsLoad(wrapped)) as Record<string, unknown>;

    expect(Object.hasOwn(result, "addedToolNames")).toBe(false);
    expect(JSON.stringify(agent.state.tools.map((tool) => tool.name))).toBe(before);
  });

  it("re-announces a tool the model cannot see, without touching the tools array", async () => {
    const { wrapped, agent } = setupPresent({});
    const before = JSON.stringify(agent.state.tools.map((tool) => tool.name));

    const result = (await runToolsLoad(wrapped)) as Record<string, unknown>;

    expect(result.addedToolNames).toEqual(["decide"]);
    expect(JSON.stringify(agent.state.tools.map((tool) => tool.name))).toBe(before);
  });
});

describe("isToolVisibleToModel", () => {
  it("reads a held, revealed or called tool as visible, and nothing else", () => {
    const held = new Set(["decide"]);
    expect(isToolVisibleToModel([], "decide", held)).toBe(true);
    expect(isToolVisibleToModel([], "decide", new Set())).toBe(false);
    expect(isToolVisibleToModel([{ role: "toolResult", addedToolNames: ["decide"] }], "decide", new Set())).toBe(true);
    expect(
      isToolVisibleToModel(
        [{ role: "assistant", content: [{ type: "toolCall", name: "Decide" }] }],
        "decide",
        new Set(),
      ),
    ).toBe(true);
    expect(isToolVisibleToModel([{ role: "user", content: "decide" }], "decide", new Set())).toBe(false);
  });
});
