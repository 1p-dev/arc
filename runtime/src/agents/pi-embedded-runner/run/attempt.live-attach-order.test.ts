/**
 * A tool loaded mid-turn joins the live tools where the next turn renders it,
 * so the next turn's request, and a compaction made from this turn's, start
 * with the tools this turn ends with and read the provider's cache. Appended
 * at the end, a load on a model without a declared universe changed the tools
 * array once at the attach and back again at the next turn (Haiku 5.5: a voice
 * call's save_memory attach left the next requests 3% cached).
 *
 * The REAL attempt builds the run's live attach and its tools, up to the
 * session's creation. The test loads tools through that attach onto the tools
 * the session was created with, then compares the array with the tools the
 * REAL attempt builds for the next turn, once the session has loaded them.
 * The run's MCP tools are loadable (the loads) and resident, with LSP tools,
 * so the rendering has its allow list and the bundle tools after it.
 *
 * The hook runner and the compaction call are imported INSIDE the cases: a
 * static import would evaluate their module graph before the harness
 * registers its mocks.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolVisibilityTurnInputs } from "../../tools/policy/turn-allow-list.js";
import type { LiveToolAttach } from "../live-tool-attach.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped at the session's creation";

type Tool = { name: string; execute?: (...args: unknown[]) => unknown };

/** The session's creation, where the tools it is created with are read and the run stops. */
const sessionSeam = vi.hoisted(() => ({ createHeadlessAgentSession: vi.fn() }));
vi.mock("../../pi-agent-session.runtime.js", () => ({
  createHeadlessAgentSession: (...args: unknown[]) => sessionSeam.createHeadlessAgentSession(...args),
}));

/** The live attach the attempt builds, kept with what the attempt built it from. */
const attachSeam = vi.hoisted(() => ({
  built: undefined as { params: { nextTurnToolOrder?: unknown }; attach: LiveToolAttach<Tool> } | undefined,
}));
vi.mock("../live-tool-attach.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../live-tool-attach.js")>();
  return {
    ...actual,
    createLiveToolAttach: (params: Parameters<typeof actual.createLiveToolAttach>[0]) => {
      const attach = actual.createLiveToolAttach(params);
      attachSeam.built = { params, attach: attach as unknown as LiveToolAttach<Tool> };
      return attach;
    },
  };
});

function mcpTool(name: string) {
  return {
    name,
    description: `${name} from the server`,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [] }),
  };
}

const LOADABLE = ["zeta_publish", "mid_fetch", "alpha_draft", "beta_send"];
const RESIDENT = ["always_on", "server_prompt"];
const LSP = ["lsp_hover", "lsp_definition"];

function inputs(loadedTools: string[]): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["sessions_spawn"], hinted: [] },
    allowlist: ["sessions_spawn", "tools_load"],
    toolPolicy: { profile: "full" },
    loadedTools,
    registryToolNames: ["sessions_spawn", "tools_load"],
    modeForcedTools: [],
  };
}

const names = (tools: readonly Tool[]) => tools.map((tool) => tool.name);

/** A `tools_load` that loaded `added`, run through the attach's own wrapper as the turn runs it. */
async function loadThrough(attach: LiveToolAttach<Tool>, added: string[]): Promise<void> {
  const [toolsLoad] = attach.wrapTools([
    { name: "tools_load", execute: async () => ({ status: "ok", addedToolNames: added }) },
  ]);
  if (!toolsLoad?.execute) {
    throw new Error("tools_load missing from the wrapped set");
  }
  await (toolsLoad.execute as () => Promise<unknown>)();
}

describe("a tool loaded mid-turn, on a model without a declared universe", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
    attachSeam.built = undefined;
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: [...LOADABLE, ...RESIDENT].map(mcpTool),
      residentToolNames: new Set(RESIDENT),
      dispose: async () => {},
    } as never);
    hoisted.createBundleLspToolRuntimeMock.mockResolvedValue({
      tools: LSP.map(mcpTool),
      dispose: async () => {},
    } as never);
    // The transcript the session is opened on is empty, and the provider's
    // auth is configured, so nothing on the way to the session stops the run.
    Object.assign(hoisted.sessionManager, { getEntries: () => [] });
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  /** One turn of the session, to its session's creation: the tools it is created with, and its live attach. */
  async function turn(loadedTools: string[], options: { flagged?: boolean } = {}) {
    const [{ createHookRunner }, { createMockPluginRegistry }] = await Promise.all([
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
    hoisted.getGlobalHookRunnerMock.mockReturnValue(
      createHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: () => ({ toolVisibilityInputs: inputs(loadedTools) }) },
        ]),
        { catchErrors: true },
      ),
    );
    let created: Tool[] | undefined;
    sessionSeam.createHeadlessAgentSession.mockReset().mockImplementation(async (opts: { customTools?: Tool[] }) => {
      created = [...(opts?.customTools ?? [])];
      throw new Error(STOP);
    });
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-attach-order-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-attach-order-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const sessionFile = path.join(workspaceDir, "attach-order.jsonl");
    await fs.writeFile(sessionFile, "", "utf8");
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "attach-order",
        sessionKey: "agent:main:main",
        sessionFile,
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-attach-order",
        provider: "openai",
        modelId: "gpt-test",
        model: (options.flagged
          ? { ...testModel, compat: { supportsDeferredToolUniverse: true } }
          : testModel) as typeof testModel,
        authStorage: {} as never,
        modelRegistry: { modelRuntime: { hasConfiguredAuth: () => true } } as never,
        thinkLevel: "off",
        senderIsOwner: true,
        disableMessageTool: true,
      }),
    ).rejects.toThrow(STOP);
    const built = attachSeam.built;
    if (!created || !built) {
      throw new Error("the attempt did not reach its session's creation");
    }
    return { created, built };
  }

  /** A load in the running turn, through the turn's own live attach, onto the tools its session was created with. */
  async function load(built: { attach: LiveToolAttach<Tool> }, added: string[]) {
    await loadThrough(built.attach, added);
  }

  async function liveAfter(loadedBefore: string[], loads: string[][]) {
    const { created, built } = await turn(loadedBefore);
    const agent = { state: { tools: [...created] } };
    built.attach.setAgent(agent);
    for (const added of loads) {
      await load(built, added);
    }
    return { agent, created, built };
  }

  it("renders as the fixture says: the allow list, the session's loads sorted inside it, then the bundle tools", async () => {
    const { created } = await turn(["mid_fetch"]);
    expect(names(created)).toEqual(["sessions_spawn", "mid_fetch", ...RESIDENT, ...LSP]);
  });

  it("puts one load where the next turn renders it, ahead of the resident MCP and LSP tools", async () => {
    const { agent } = await liveAfter(["mid_fetch"], [["beta_send"]]);
    const next = await turn(["mid_fetch", "beta_send"]);

    expect(names(agent.state.tools)).toEqual(names(next.created));
    expect(names(agent.state.tools)).toEqual(["sessions_spawn", "beta_send", "mid_fetch", ...RESIDENT, ...LSP]);
  });

  it("puts several tools loaded at once where the next turn renders them", async () => {
    const { agent } = await liveAfter(["mid_fetch"], [["zeta_publish", "alpha_draft"]]);
    const next = await turn(["mid_fetch", "zeta_publish", "alpha_draft"]);

    expect(names(agent.state.tools)).toEqual(names(next.created));
  });

  it("keeps the order across several loads in one run", async () => {
    const { agent } = await liveAfter([], [["zeta_publish"], ["alpha_draft", "mid_fetch"], ["beta_send"]]);
    const next = await turn(["zeta_publish", "alpha_draft", "mid_fetch", "beta_send"]);

    expect(names(agent.state.tools)).toEqual(names(next.created));
  });

  it("leaves the array as it is for a load of a tool already there", async () => {
    const { created, built } = await turn(["mid_fetch"]);
    const agent = { state: { tools: [...created] } };
    built.attach.setAgent(agent);
    const before = agent.state.tools;

    await load(built, ["mid_fetch"]);

    expect(agent.state.tools).toBe(before);
    expect(names(agent.state.tools)).toEqual(names(created));
  });

  it("makes a compaction after the attach send the tools the next turn, and a run that only compacts, render", async () => {
    const { agent } = await liveAfter(["mid_fetch"], [["beta_send"]]);
    const next = await turn(["mid_fetch", "beta_send"]);
    const { runCompactionCacheCall } = await import("../../compaction-cache-call.js");
    const sent: Context[] = [];
    const model = { provider: "openai", id: "gpt-test" };
    const now = 2_000_000_000;
    const measured = (promptTokens: number) =>
      ({
        role: "assistant",
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "mid_fetch", arguments: {} }],
        usage: { input: 10, cacheRead: promptTokens - 10, cacheWrite: 0, output: 5 },
        timestamp: now - 1_000,
      }) as unknown as AgentMessage;
    const result = (id: string) =>
      ({
        role: "toolResult",
        toolCallId: id,
        toolName: "mid_fetch",
        content: [{ type: "text", text: "out" }],
      }) as unknown as AgentMessage;

    await runCompactionCacheCall({
      agent: {
        state: {
          systemPrompt: "SYSTEM",
          model,
          thinkingLevel: "off",
          tools: agent.state.tools,
          messages: [
            { role: "user", content: "go", timestamp: now - 60_000 } as AgentMessage,
            measured(50_000),
            result("call_50000"),
            measured(70_000),
            result("call_70000"),
          ],
        },
        convertToLlm: (input: AgentMessage[]) => input,
        streamFunction: (_model: unknown, context: Context) => {
          sent.push(context);
          return {
            result: async () =>
              ({
                role: "assistant",
                provider: model.provider,
                model: model.id,
                stopReason: "stop",
                content: [{ type: "text", text: "## Goal\n- go\n\n## Next steps\n- on" }],
                usage: { input: 10, cacheRead: 50_000, cacheWrite: 0, output: 10 },
                timestamp: now,
              }) as unknown as AssistantMessage,
          };
        },
        getApiKey: async () => "key-for-test",
      } as never,
      contextWindowTokens: 100_000,
      instruction: "Summarize.",
      estimatedInstructionTokens: 100,
      replyRoomTokens: 10_000,
      cacheLifetime: "unknown",
      signal: new AbortController().signal,
      now: () => now,
    });

    expect(sent).toHaveLength(1);
    expect(names(sent[0]?.tools as Tool[])).toEqual(names(next.created));
  });
});

describe("a tool loaded mid-turn, on a model with a declared universe", () => {
  const tempPaths: string[] = [];

  beforeEach(() => {
    resetEmbeddedAttemptHarness();
    attachSeam.built = undefined;
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: [...LOADABLE, ...RESIDENT].map(mcpTool),
      residentToolNames: new Set(RESIDENT),
      dispose: async () => {},
    } as never);
    Object.assign(hoisted.sessionManager, { getEntries: () => [] });
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  it("appends nothing and moves nothing: the universe was declared at the session's first turn", async () => {
    const [{ createHookRunner }, { createMockPluginRegistry }] = await Promise.all([
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
    hoisted.getGlobalHookRunnerMock.mockReturnValue(
      createHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: () => ({ toolVisibilityInputs: inputs(["mid_fetch"]) }) },
        ]),
        { catchErrors: true },
      ),
    );
    let created: Tool[] | undefined;
    sessionSeam.createHeadlessAgentSession.mockReset().mockImplementation(async (opts: { customTools?: Tool[] }) => {
      created = [...(opts?.customTools ?? [])];
      throw new Error(STOP);
    });
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-attach-order-flagged-"));
    tempPaths.push(workspaceDir);
    const sessionFile = path.join(workspaceDir, "attach-order.jsonl");
    await fs.writeFile(sessionFile, "", "utf8");
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    await expect(
      runEmbeddedAttempt({
        sessionId: "attach-order-flagged",
        sessionKey: "agent:main:main",
        sessionFile,
        workspaceDir,
        agentDir: workspaceDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-attach-order-flagged",
        // PR #868 (9116f764cd) gated `modelSupportsDeferredToolUniverse` on direct
        // `anthropic-messages` routes (`appliesAnthropicRunToolPlan`), so the
        // declared-universe fixture must use a direct Anthropic Messages model rather
        // than the default OpenAI `testModel`.
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        model: {
          ...testModel,
          api: "anthropic-messages",
          provider: "anthropic",
          id: "claude-sonnet-5-5",
          compat: { supportsDeferredToolUniverse: true },
        } as typeof testModel,
        authStorage: {} as never,
        modelRegistry: { modelRuntime: { hasConfiguredAuth: () => true } } as never,
        thinkLevel: "off",
        senderIsOwner: true,
        disableMessageTool: true,
      }),
    ).rejects.toThrow(STOP);
    const built = attachSeam.built;
    if (!created || !built) {
      throw new Error("the attempt did not reach its session's creation");
    }
    // The run takes no order to keep: its array is the declared universe.
    expect(built.params.nextTurnToolOrder).toBeUndefined();
    const agent = { state: { tools: [...created] } };
    built.attach.setAgent(agent);
    const before = agent.state.tools;

    await loadThrough(built.attach, ["beta_send"]);

    expect(agent.state.tools).toBe(before);
    expect(names(agent.state.tools)).toEqual(names(created));
  });
});
