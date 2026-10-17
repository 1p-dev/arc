import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { callNotRunNote, createToolsLoadTool } from "../tools/policy/tools-load.js";
import { createLiveToolAttach } from "./live-tool-attach.js";
import { createRunToolPlan, INERT_RUN_TOOL_PLAN, type RunToolPlan } from "./run-tool-plan.js";

/**
 * The re-load half of the 0.3.244 loop, over the REAL tools_load, the REAL
 * adapter and the REAL live attach.
 *
 * `tools_load` answers a re-load with `loaded: []` and `alreadyPresent: [...]`.
 * Until this, live attach read only `addedToolNames`, so a re-load attached
 * nothing, replayed no parked call and re-announced nothing: the model was told
 * "already attached, no action needed", called again, and the call was rewritten
 * into the same load. Nothing in the chain was a failure, so no guard counted it
 * (sd244jobs2: 30 no-ops; sd244br1: 22 with no breaker at all).
 *
 * The result shape is not restated here. It is whatever the tool returns today,
 * through the adapter that coerces it, which is the only reason this test can
 * tell that the reader and the producer still meet.
 */

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: () => false,
    runAfterToolCall: async () => {},
  }),
}));

vi.mock("../pi-tools.before-tool-call.js", () => ({
  consumeAdjustedParamsForToolCall: () => undefined,
  isToolWrappedWithBeforeToolCallHook: () => false,
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));

vi.mock("../tools/registry/catalog.js", () => ({
  getTool: (name: string) => ({ name, description: `${name} does a thing.` }),
  listTools: () => [{ name: "oc_resource_status", description: "oc_resource_status does a thing." }],
}));

vi.mock("../tools/registry/toolsets.js", () => ({
  getToolset: () => undefined,
  listToolsets: () => [],
}));

vi.mock("../tools/policy/allowlist.js", () => ({
  readAgentToolAllowlist: async () => null,
}));

// The session already holds the tool: every load of it from here is the no-op.
vi.mock("../tools/policy/session-loaded-tools.js", () => ({
  loadTools: async (_agentId: string, _sessionKey: string, toolNames: readonly string[]) => ({
    added: [],
    alreadyPresent: [...toolNames],
  }),
}));

const LOADED = "oc_resource_status";

type LiveTool = { name: string; execute?: (...args: never[]) => unknown };

type AnyAgentTool = Parameters<typeof toToolDefinitions>[0][number];

function realToolsLoadDefinition() {
  const [definition] = toToolDefinitions([
    createToolsLoadTool("agent:main:already-present", "main", true) as unknown as AnyAgentTool,
  ]);
  return definition;
}

function setup(params?: { plan?: RunToolPlan; realCall?: () => unknown; deferred?: string[] }) {
  const deferred = params?.deferred ?? [LOADED];
  const allowedToolNames = new Set(["tools_load"]);
  const loadableToolNames = new Set(deferred);
  const attach = createLiveToolAttach<LiveTool>({
    resolveDefs: () => [],
    allowedToolNames,
    loadableToolNames,
    toolPlan:
      params?.plan ?? createRunToolPlan({ kernel: ["tools_load"], deferred, enabled: true, fingerprint: "fp-1" }),
    runId: "run-already-present",
    sessionKey: "agent:main:already-present",
  });
  const definition = realToolsLoadDefinition();
  const [wrapped] = attach.wrapTools([definition as unknown as LiveTool]);
  const live: LiveTool[] = deferred.map((name) => ({
    name,
    execute: (params?.realCall ?? (() => ({ status: "ok" }))) as never,
  }));
  const agent = { state: { tools: [wrapped, ...live] } };
  attach.setAgent(agent);
  const load = async (options?: {
    toolCallId?: string;
    tools?: string[];
    toolsets?: string[];
    call?: Record<string, unknown>;
  }) =>
    (await (wrapped.execute as (...args: unknown[]) => Promise<unknown>)(
      options?.toolCallId ?? "call-1",
      {
        tools: options?.tools ?? [LOADED],
        ...(options?.toolsets ? { toolsets: options.toolsets } : {}),
        ...(options?.call ? { call: options.call } : {}),
      },
      undefined,
      undefined,
      {},
    )) as Record<string, unknown>;
  return { load, allowedToolNames, loadableToolNames, agent };
}

describe("a tools_load that answers alreadyPresent", () => {
  it("still reports the names it did not add, which is what the attach reads", async () => {
    const { load } = setup();

    const result = await load();

    expect((result.details as { loaded: string[] }).loaded).toEqual([]);
    expect((result.details as { alreadyPresent: string[] }).alreadyPresent).toEqual([LOADED]);
  });

  it("puts the name back on the dispatch surface without appending a definition", async () => {
    const { load, allowedToolNames, loadableToolNames, agent } = setup();
    const before = agent.state.tools.map((tool) => tool.name);

    await load();

    expect(allowedToolNames.has(LOADED)).toBe(true);
    expect(loadableToolNames.has(LOADED)).toBe(false);
    // The plan declared it, so the array pi serialises does not move.
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(before);
  });

  it("re-announces the declared name so its tool_reference is emitted again", async () => {
    // The compaction case: the turn that carried the original announcement is
    // summarised away, so the schema is no longer in the model's context. One
    // re-load has to be enough to reveal it.
    const { load } = setup();

    const result = await load();

    expect(result.addedToolNames).toEqual([LOADED]);
  });

  it("leaves the result untouched on an unflagged run, where the tool is in the kernel", async () => {
    const { load } = setup({ plan: INERT_RUN_TOOL_PLAN });

    const result = await load();

    expect(result.addedToolNames).toBeUndefined();
    expect(Object.hasOwn(result, "addedToolNames")).toBe(false);
  });

  it("runs the call the load carries, so the model gets its answer from one load", async () => {
    const realResult: Record<string, unknown> = { status: "ok", content: [{ type: "text", text: "cpu 12%" }] };
    const { load } = setup({ realCall: () => realResult });

    const result = await load({ toolCallId: "call-parked", call: {} });

    expect(result).toBe(realResult);
    expect(result.addedToolNames).toEqual([LOADED]);
  });

  it("puts every name beside a call back on the dispatch surface, says the call did not run, and runs nothing", async () => {
    // A call beside several names names no one tool to run. The load still
    // goes through for all of them; refusing it read as "a load takes one
    // tool" and the model loaded each tool on its own (2026-10-17).
    const realCall = vi.fn(() => ({ status: "ok" }));
    const { load, allowedToolNames, loadableToolNames } = setup({ realCall, deferred: [LOADED, "web_search"] });

    const result = await load({ tools: [LOADED, "web_search"], call: {} });

    const details = result.details as { status: string; alreadyPresent: string[]; message: string };
    expect(details.status).toBe("ok");
    expect(details.alreadyPresent).toEqual([LOADED, "web_search"]);
    expect(details.message).toContain(callNotRunNote(true));
    expect([...allowedToolNames].toSorted()).toEqual([LOADED, "tools_load", "web_search"].toSorted());
    expect(loadableToolNames.size).toBe(0);
    expect(realCall).not.toHaveBeenCalled();
  });

  it("loads beside a toolset and a call without running it, and still refuses a call that is not an object", async () => {
    const realCall = vi.fn(() => ({ status: "ok" }));
    const { load, allowedToolNames } = setup({ realCall });

    const withToolset = await load({ toolsets: ["web"], call: {} });
    const notAnObject = await load({ call: "run it" as never });

    const toolsetDetails = withToolset.details as { status: string; message: string };
    expect(toolsetDetails.status).toBe("ok");
    expect(toolsetDetails.message).toContain(callNotRunNote(true));
    expect(allowedToolNames.has(LOADED)).toBe(true);
    expect((notAnObject.details as { error?: string }).error).toBe("invalid_argument");
    expect(realCall).not.toHaveBeenCalled();
  });
});

describe("the identical no-op guard", () => {
  it("answers the third identical no-op of a run with an error", async () => {
    const { load } = setup();

    const first = await load();
    const second = await load();
    const third = await load();

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(third.isError).toBe(true);
    const text = (third.content as Array<{ text?: string }>).map((block) => block.text).join(" ");
    expect(text).toContain(LOADED);
    expect(text).toContain("call it directly");
    expect((third.details as { repeats: number }).repeats).toBe(3);
  });

  it("counts a repeated refusal too, on the refusal's own shape", async () => {
    // A refusal is as repeatable as a no-op and just as invisible: it returns
    // status:"error" with no isError, so neither breaker ever sees it.
    const { load } = setup({ deferred: [LOADED] });

    const first = await load({ tools: ["not_a_real_tool_name"] });
    await load({ tools: ["not_a_real_tool_name"] });
    const third = await load({ tools: ["not_a_real_tool_name"] });

    expect(first.isError).toBeUndefined();
    expect(third.isError).toBe(true);
    expect((third.details as { error: string }).error).toBe("tools_load_noop_repeat");
  });

  it("counts each set of names on its own, so another load in the same run is not punished", async () => {
    const { load } = setup({ deferred: [LOADED, "web_search"] });

    await load();
    await load();
    const otherThird = await load({ tools: ["web_search"] });
    const sameThird = await load();

    expect(otherThird.isError).toBeUndefined();
    expect(sameThird.isError).toBe(true);
  });
});
