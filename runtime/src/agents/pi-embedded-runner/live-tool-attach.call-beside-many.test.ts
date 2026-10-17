/**
 * A `call` beside several names, or beside a toolset, over the REAL tools_load,
 * the REAL adapter and the REAL live attach.
 *
 * `call` runs exactly one tool, so this shape names no tool to run. It used to
 * be refused, and an agent read the refusal as "a load takes one tool" and
 * loaded each tool on its own (2026-10-17). Now everything it names loads and
 * attaches as a load without `call` would, nothing runs, and the result says
 * why. The one-tool shortcut is unchanged: it still runs its call.
 *
 * The result is whatever the tool returns today, through the adapter that
 * coerces it, so the reader (the live attach) and the producer meet here.
 */
import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { callNotRunNote, createToolsLoadTool } from "../tools/policy/tools-load.js";
import { createLiveToolAttach } from "./live-tool-attach.js";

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
  listTools: () => [],
  searchTools: () => [],
}));

vi.mock("../tools/registry/toolsets.js", () => ({
  getToolset: (id: string) => (id === "web" ? { id: "web", tools: ["web_search", "web_fetch"] } : undefined),
  listToolsets: () => [{ id: "web", tools: ["web_search", "web_fetch"] }],
}));

vi.mock("../tools/policy/allowlist.js", () => ({
  readAgentToolAllowlist: async () => null,
}));

// Nothing is loaded yet: every load adds what it names.
vi.mock("../tools/policy/session-loaded-tools.js", () => ({
  loadTools: async (_agentId: string, _sessionKey: string, toolNames: readonly string[]) => ({
    added: [...toolNames],
    alreadyPresent: [],
  }),
}));

const UNIVERSE = ["web_search", "web_fetch", "write"];

type LiveTool = { name: string; execute?: (...args: never[]) => unknown };

type AnyAgentTool = Parameters<typeof toToolDefinitions>[0][number];

type LoadResult = {
  content: Array<{ type: string; text?: string }>;
  details?: { status?: string; loaded?: string[]; message?: string };
  addedToolNames?: string[];
};

function setup() {
  const executes = new Map(
    UNIVERSE.map(
      (name) =>
        [name, vi.fn(async (..._args: unknown[]) => ({ content: [{ type: "text", text: `${name} ran` }] }))] as const,
    ),
  );
  const universe: LiveTool[] = UNIVERSE.map((name) => ({ name, execute: executes.get(name) as never }));
  const allowedToolNames = new Set(["tools_load"]);
  const loadableToolNames = new Set(UNIVERSE);
  const attach = createLiveToolAttach<LiveTool>({
    resolveDefs: (names) => universe.filter((tool) => names.includes(tool.name)),
    allowedToolNames,
    loadableToolNames,
    runId: "run-call-beside-many",
    sessionKey: "agent:main:call-beside-many",
  });
  const [definition] = toToolDefinitions([
    createToolsLoadTool("agent:main:call-beside-many", "main", true) as unknown as AnyAgentTool,
  ]);
  const [wrapped] = attach.wrapTools([definition as unknown as LiveTool]);
  const agent = { state: { tools: [wrapped] } };
  attach.setAgent(agent);
  // Positional, as the runner calls a tool: (toolCallId, params, signal, onUpdate, ctx).
  const load = async (params: Record<string, unknown>) =>
    (await (wrapped.execute as (...args: unknown[]) => Promise<unknown>)(
      "call-1",
      params,
      undefined,
      undefined,
      {},
    )) as LoadResult;
  const ran = () => [...executes].filter(([, execute]) => execute.mock.calls.length > 0).map(([name]) => name);
  const attached = () => agent.state.tools.map((tool) => tool.name).filter((name) => name !== "tools_load");
  return { load, ran, attached, executes, allowedToolNames, loadableToolNames };
}

describe("a tools_load whose call sits beside several names", () => {
  it("loads and attaches every name, runs none of them, and says why the call did not run", async () => {
    const { load, ran, attached, allowedToolNames, loadableToolNames } = setup();

    const result = await load({ tools: ["web_search", "web_fetch"], call: { query: "cats" } });

    expect(result.details).toMatchObject({ status: "ok", loaded: ["web_search", "web_fetch"] });
    expect(result.addedToolNames).toEqual(["web_search", "web_fetch"]);
    expect(attached()).toEqual(["web_search", "web_fetch"]);
    expect(allowedToolNames.has("web_search") && allowedToolNames.has("web_fetch")).toBe(true);
    expect(loadableToolNames.has("web_search") || loadableToolNames.has("web_fetch")).toBe(false);
    expect(ran()).toEqual([]);
    expect(result.details?.message).toContain(callNotRunNote(true));
    // What the model reads is the payload as text: the note is in it.
    expect(result.content.map((block) => block.text).join("\n")).toContain("`call` did not run");
  });

  it("treats a repeated name as several, exactly as the replay does, so nothing runs and the note says so", async () => {
    const { load, ran, attached } = setup();

    const result = await load({ tools: ["write", "write"], call: { path: "a.md", content: "b" } });

    expect(attached()).toEqual(["write"]);
    expect(ran()).toEqual([]);
    expect(result.details?.message).toContain(callNotRunNote(true));
  });
});

describe("a tools_load whose call sits beside a toolset", () => {
  it("attaches the whole toolset and runs nothing", async () => {
    const { load, ran, attached } = setup();

    const result = await load({ toolsets: ["web"], call: { query: "cats" } });

    expect(result.details).toMatchObject({ status: "ok", loaded: ["web_search", "web_fetch"] });
    expect(attached()).toEqual(["web_search", "web_fetch"]);
    expect(ran()).toEqual([]);
    expect(result.details?.message).toContain(callNotRunNote(true));
  });

  it("attaches one named tool and a toolset beside a call, and runs nothing", async () => {
    const { load, ran, attached } = setup();

    const result = await load({ tools: ["write"], toolsets: ["web"], call: { path: "a.md", content: "b" } });

    expect(attached().toSorted()).toEqual(["web_fetch", "web_search", "write"]);
    expect(ran()).toEqual([]);
    expect(result.details?.message).toContain(callNotRunNote(true));
  });
});

describe("a tools_load whose call sits beside exactly one name", () => {
  it("still runs the call and returns that tool's result, with no note", async () => {
    const { load, ran, attached, executes } = setup();

    const result = await load({ tools: ["web_search"], call: { query: "cats" } });

    expect(attached()).toEqual(["web_search"]);
    expect(ran()).toEqual(["web_search"]);
    expect(executes.get("web_search")?.mock.calls[0]?.[1]).toEqual({ query: "cats" });
    expect(result.content).toEqual([{ type: "text", text: "web_search ran" }]);
    expect(result.addedToolNames).toEqual(["web_search"]);
    expect(JSON.stringify(result)).not.toContain("`call` did not run");
  });
});
